import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

import { completeChatJson, GroqError } from '../lib/groq';
import { MAX_MILEAGE, requireCurrentMileage } from '../lib/mileage';
import { planKey } from '../lib/plan-key';
import { prisma } from '../lib/prisma';
import { HttpError } from '../middleware/error';
import type { AdviceRecommendation, AdviceResponse } from '../types';

const MAX_RECOMMENDATIONS = 40;
const MAX_TITLE_LENGTH = 200;
const MAX_REASON_LENGTH = 300;
const MAX_SUMMARY_LENGTH = 2000;
const MAX_HISTORY = 10;

type PlannedJob = { title: string; mileage: number | null };
type JobGroup = { title: string; mileages: number[]; reason?: string };

const historyItemSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: z.string().trim().min(1).max(1000) }),
  z.object({
    role: z.literal('assistant'),
    content: z.string().trim().max(MAX_SUMMARY_LENGTH),
    recommendations: z
      .array(z.object({ title: z.string().trim().min(1).max(MAX_TITLE_LENGTH), recommendedMileage: z.number() }))
      .max(MAX_RECOMMENDATIONS)
      .default([]),
  }),
]);

const adviceBodySchema = z.object({
  question: z.string().trim().min(1).max(1000).optional(),
  history: z.array(historyItemSchema).max(MAX_HISTORY).default([]),
});

const modelJobSchema = z.object({
  title: z.string().trim().min(1),
  mileages: z.unknown().optional(),
  recommendedMileage: z.unknown().optional(),
  reason: z.string().trim().nullish().catch(null),
});

const modelAnswerSchema = z.object({
  summary: z.string().trim().nullish(),
  jobs: z.array(z.unknown()).nullish(),
  recommendations: z.array(z.unknown()).nullish(),
});

const systemPrompt = [
  'You are a car maintenance advisor chatting with the owner and helping to build a mileage-based maintenance plan.',
  'The car, its completed service history and already planned jobs are given below.',
  'Answer the latest user message in the context of the conversation.',
  'When the user asks for a plan over a period or a mileage range, cover the whole range: list every occurrence of recurring jobs in "mileages".',
  'If the user gives a period in time, convert it to mileage using their stated yearly distance, or assume about 15000 km per year and mention that in the summary.',
  'When the user asks to change an earlier proposal, return the full revised proposal.',
  'When the user only asks a question, answer it and return an empty "jobs" array. Ask a clarifying question only if the request cannot be answered sensibly.',
  'If no range is given, suggest the nearest useful jobs.',
  `All mileages are absolute odometer readings in whole kilometers, each greater than or equal to car.mileageKm, at most ${MAX_RECOMMENDATIONS} values in total. For overdue or urgent jobs use car.mileageKm.`,
  'Count intervals from the last matching job in the history when it is known.',
  'Do not repeat jobs already listed in "planned" at about the same mileage.',
  'Respect the powertrain. Do not present an interval as the manufacturer schedule.',
  'Politely decline topics unrelated to cars.',
  'title is a short job name under 50 characters without the mileage, reason is one short sentence, summary is a few sentences of plain text without markdown.',
  'Write all text in Russian unless the user writes in another language.',
  'Answer with a JSON object only: {"summary": string, "jobs": [{"title": string, "mileages": number[], "reason": string}]}.',
].join(' ');

function groupJobs(jobs: PlannedJob[]): JobGroup[] {
  const groups = new Map<string, JobGroup>();
  for (const job of jobs) {
    const key = job.title.trim().toLowerCase();
    const group = groups.get(key) ?? { title: job.title, mileages: [] };
    if (job.mileage != null) group.mileages.push(job.mileage);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function historyMessage(item: z.infer<typeof historyItemSchema>) {
  if (item.role === 'user') return { role: 'user' as const, content: item.content };
  const jobs = groupJobs(item.recommendations.map((rec) => ({ title: rec.title, mileage: rec.recommendedMileage })));
  return { role: 'assistant' as const, content: JSON.stringify({ summary: item.content, jobs }) };
}

function parseModelAnswer(text: string) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GroqError('Groq returned an invalid answer', 502);
  }

  const parsed = modelAnswerSchema.safeParse(json);
  if (!parsed.success) {
    throw new GroqError('Groq returned an invalid answer', 502);
  }
  return parsed.data;
}

function toMileage(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[\s,]/g, '');
  return /^\d+(\.\d+)?$/.test(digits) ? Number(digits) : null;
}

function jobMileages(job: z.infer<typeof modelJobSchema>): number[] {
  const raw: unknown[] = Array.isArray(job.mileages) && job.mileages.length > 0
    ? job.mileages
    : [job.mileages ?? job.recommendedMileage];
  return raw.map(toMileage).filter((mileage): mileage is number => mileage != null);
}

/** Некорректные работы из ответа модели пропускаются, чтобы не терять весь ответ. */
function expandJobs(jobs: unknown[], currentMileage: number, planned: PlannedJob[]): AdviceRecommendation[] {
  const seen = new Set(planned.map((job) => planKey(job.title, job.mileage)));
  const result: AdviceRecommendation[] = [];

  for (const raw of jobs) {
    const parsed = modelJobSchema.safeParse(raw);
    if (!parsed.success) continue;
    const job = parsed.data;
    const title = job.title.slice(0, MAX_TITLE_LENGTH).trim();
    const reason = (job.reason ?? '').slice(0, MAX_REASON_LENGTH).trim();
    const mileages = jobMileages(job);

    for (const mileage of mileages) {
      const recommendedMileage = Math.min(Math.max(Math.round(mileage), currentMileage), MAX_MILEAGE);
      const key = planKey(title, recommendedMileage);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ title, recommendedMileage, reason });
    }
  }

  return result
    .sort((a, b) => a.recommendedMileage - b.recommendedMileage)
    .slice(0, MAX_RECOMMENDATIONS);
}

export async function adviseCar(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const { question, history } = adviceBodySchema.parse(req.body ?? {});

    const car = await prisma.car.findFirst({
      where: { id: carId, userId: req.user!.id },
      select: {
        id: true,
        make: true,
        model: true,
        year: true,
        mileage: true,
        engineType: true,
        transmission: true,
        drive: true,
        displacement: true,
        power: true,
      },
    });

    if (!car) {
      throw new HttpError(404, 'Car not found');
    }

    const currentMileage = await requireCurrentMileage(car);

    const [services, plannedRecords] = await Promise.all([
      prisma.serviceRecord.findMany({
        where: { carId: car.id, status: 'completed' },
        orderBy: [{ mileage: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        take: 20,
        select: {
          title: true,
          kind: true,
          mileage: true,
          notes: true,
          performedAt: true,
          items: { orderBy: { position: 'asc' }, select: { name: true } },
        },
      }),
      prisma.serviceRecord.findMany({
        where: { carId: car.id, status: 'planned' },
        orderBy: { recommendedMileage: 'asc' },
        select: { title: true, recommendedMileage: true },
      }),
    ]);

    const planned = plannedRecords.map((plan) => ({ title: plan.title, mileage: plan.recommendedMileage }));
    const context = {
      today: new Date().toISOString().slice(0, 10),
      car: {
        make: car.make,
        model: car.model,
        year: car.year,
        mileageKm: currentMileage,
        engineType: car.engineType,
        transmission: car.transmission,
        drive: car.drive,
        displacementL: car.displacement,
        powerHp: car.power,
      },
      services: services.map((service) => ({
        title: service.title,
        kind: service.kind,
        mileageKm: service.mileage,
        notes: service.notes?.slice(0, MAX_REASON_LENGTH) ?? undefined,
        performedAt: service.performedAt?.toISOString().slice(0, 10),
        parts: service.items.map((item) => item.name.slice(0, 100)),
      })),
      planned: groupJobs(planned.slice(0, 100)),
    };

    const text = await completeChatJson([
      { role: 'system', content: `${systemPrompt}\n\nCar data: ${JSON.stringify(context)}` },
      ...history.map(historyMessage),
      { role: 'user', content: question ?? 'Какое обслуживание стоит запланировать в ближайшее время?' },
    ]);

    const answer = parseModelAnswer(text);
    const body: AdviceResponse = {
      summary: (answer.summary ?? '').slice(0, MAX_SUMMARY_LENGTH),
      recommendations: expandJobs([...(answer.jobs ?? []), ...(answer.recommendations ?? [])], currentMileage, planned),
    };
    if (!body.summary && body.recommendations.length === 0) {
      throw new GroqError('Groq returned an empty answer', 502);
    }
    res.json(body);
  } catch (err) {
    if (err instanceof GroqError) {
      next(new HttpError(err.status, err.message));
      return;
    }
    next(err);
  }
}
