import type { ServiceInvoice, ServiceItem, ServiceRecord } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import fs from 'fs/promises';
import { z } from 'zod';

import { assertPlannedMileage, MAX_MILEAGE, raiseCarMileage, requireCurrentMileage } from '../lib/mileage';
import { planKey } from '../lib/plan-key';
import { prisma } from '../lib/prisma';
import { serviceInvoiceAbsolutePath, serviceInvoicePublicUrl } from '../lib/uploads';
import { HttpError } from '../middleware/error';
import type {
  ServiceDetailsResponse,
  ServiceInvoiceResponse,
  ServiceListResponse,
  ServicePlanBatchResponse,
  ServiceRecordResponse,
} from '../types';

const serviceItemSchema = z.object({
  name: z.string().trim().min(1).max(500),
  quantity: z.coerce.number().int().min(1).max(20),
  price: z.coerce.number().min(0),
});

const createServiceSchema = z
  .object({
    kind: z.enum(['maintenance', 'repair']),
    mileage: z.coerce.number().int().min(0),
    laborCost: z.coerce.number().min(0),
    repair: z.string().trim().min(1).max(200).optional(),
    items: z.array(serviceItemSchema).min(1),
  })
  .superRefine((data, ctx) => {
    if (data.kind === 'repair' && !data.repair) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repair'],
        message: 'Describe what was repaired',
      });
    }
  });

const planTitleSchema = z.string().trim().min(1).max(200);
const planMileageSchema = z.number().int().min(0).max(MAX_MILEAGE);
const planNotesSchema = z
  .string()
  .trim()
  .max(1000)
  .nullish()
  .transform((notes) => (notes === undefined ? undefined : notes || null));

const createPlanSchema = z.object({
  status: z.literal('planned'),
  title: planTitleSchema,
  recommendedMileage: planMileageSchema,
  notes: planNotesSchema,
});

const createPlanBatchSchema = z.object({
  plans: z.array(createPlanSchema.omit({ status: true })).min(1).max(50),
});

const updatePlanSchema = z
  .object({
    title: planTitleSchema.optional(),
    recommendedMileage: planMileageSchema.optional(),
    notes: planNotesSchema,
  })
  .strict();

const completeServiceSchema = z.object({
  mileage: z.coerce.number().int().min(0).max(MAX_MILEAGE),
  laborCost: z.coerce.number().min(0),
  items: z.array(serviceItemSchema).min(1),
});

function serviceCompletion(
  mileage: number,
  laborCost: number,
  input: z.infer<typeof serviceItemSchema>[],
) {
  const items = input.map((item, position) => ({
    name: item.name,
    quantity: item.quantity,
    price: item.price,
    position,
  }));
  const partsTotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);

  return {
    status: 'completed' as const,
    mileage,
    laborCost,
    cost: laborCost + partsTotal,
    performedAt: new Date(),
    items: { create: items },
  };
}

function serviceTitle(kind: 'maintenance' | 'repair', mileage: number, repair?: string) {
  if (kind === 'maintenance') {
    return `Service at ${new Intl.NumberFormat('en-US').format(mileage)} km`;
  }

  return `Repair ${repair}`;
}

const updateServiceSchema = z
  .object({
    status: z.enum(['planned', 'completed']).optional(),
    title: z.string().min(1).optional(),
    recommendedMileage: z.coerce.number().int().min(0).optional(),
    performedAt: z.coerce.date().optional(),
    mileage: z.coerce.number().int().min(0).optional(),
    cost: z.coerce.number().min(0).optional(),
    workshop: z.string().min(1).optional(),
    category: z.string().min(1).optional(),
    notes: z.string().min(1).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.status === 'completed') {
      if (data.mileage == null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['mileage'],
          message: 'mileage is required when completing a service',
        });
      }
      if (data.cost == null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cost'],
          message: 'cost is required when completing a service',
        });
      }
      if (data.performedAt == null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['performedAt'],
          message: 'performedAt is required when completing a service',
        });
      }
    }
  });

const listQuerySchema = z.object({
  status: z.enum(['planned', 'completed', 'all']).default('all'),
});

export function serializeInvoice(carId: string, invoice: ServiceInvoice): ServiceInvoiceResponse {
  return {
    id: invoice.id,
    serviceId: invoice.serviceId,
    url: serviceInvoicePublicUrl(carId, invoice.serviceId, invoice.filename),
    mimeType: invoice.mimeType,
    size: invoice.size,
    originalName: invoice.originalName,
    createdAt: invoice.createdAt,
  };
}

const serviceInclude = {
  items: { orderBy: { position: 'asc' as const } },
  invoices: { orderBy: { createdAt: 'asc' as const } },
};

function serializeService(
  service: ServiceRecord & { items: ServiceItem[]; invoices: ServiceInvoice[] },
): ServiceRecordResponse {
  return {
    id: service.id,
    carId: service.carId,
    status: service.status,
    kind: service.kind,
    title: service.title,
    recommendedMileage: service.recommendedMileage,
    performedAt: service.performedAt,
    mileage: service.mileage,
    laborCost: service.laborCost == null ? null : toNumber(service.laborCost),
    cost: service.cost == null ? null : toNumber(service.cost),
    workshop: service.workshop,
    category: service.category,
    notes: service.notes,
    createdAt: service.createdAt,
    updatedAt: service.updatedAt,
    items: service.items.map((item) => ({
      id: item.id,
      serviceId: item.serviceId,
      name: item.name,
      quantity: item.quantity,
      price: toNumber(item.price),
      position: item.position,
      createdAt: item.createdAt,
    })),
    invoices: service.invoices.map((invoice) => serializeInvoice(service.carId, invoice)),
  };
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  if (value != null && typeof value === 'object' && 'toNumber' in value) {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value);
}

async function getOwnedCar(carId: string, userId: string) {
  const car = await prisma.car.findFirst({
    where: { id: carId, userId },
  });

  if (!car) {
    throw new HttpError(404, 'Car not found');
  }

  return car;
}

export async function listServices(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const { status } = listQuerySchema.parse(req.query);
    await getOwnedCar(carId, req.user!.id);

    const records = await prisma.serviceRecord.findMany({
      where: {
        carId,
        ...(status === 'all' ? {} : { status }),
      },
      orderBy: [{ mileage: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      select: {
        id: true,
        status: true,
        title: true,
        kind: true,
        recommendedMileage: true,
        cost: true,
        mileage: true,
        performedAt: true,
        notes: true,
      },
    });

    const services = records.map((record) => ({
      id: record.id,
      status: record.status,
      title: record.title,
      kind: record.kind,
      recommendedMileage: record.recommendedMileage,
      cost: record.cost == null ? null : toNumber(record.cost),
      mileage: record.mileage,
      performedAt: record.performedAt,
      notes: record.notes,
    }));

    const completed = services.filter((record) => record.status === 'completed');
    const totalCost = completed.reduce((sum, record) => sum + (record.cost ?? 0), 0);
    const latestMileage = completed.reduce<number | null>((max, record) => {
      if (record.mileage == null) return max;
      return max == null || record.mileage > max ? record.mileage : max;
    }, null);

    const body: ServiceListResponse = { services, totalCost, latestMileage };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function createService(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const car = await getOwnedCar(carId, req.user!.id);

    if (req.body?.status === 'planned') {
      const plan = createPlanSchema.parse(req.body);
      await assertPlannedMileage(car, plan.recommendedMileage);

      const planned = await prisma.serviceRecord.create({
        data: {
          carId,
          status: 'planned',
          kind: 'maintenance',
          title: plan.title,
          recommendedMileage: plan.recommendedMileage,
          notes: plan.notes ?? null,
        },
        include: serviceInclude,
      });

      const planBody: ServiceDetailsResponse = { service: serializeService(planned) };
      res.status(201).json(planBody);
      return;
    }

    const data = createServiceSchema.parse(req.body);
    const title = serviceTitle(data.kind, data.mileage, data.repair);

    const service = await prisma.$transaction(async (tx) => {
      const created = await tx.serviceRecord.create({
        data: {
          carId,
          kind: data.kind,
          title,
          recommendedMileage: data.kind === 'maintenance' ? data.mileage : undefined,
          notes: data.kind === 'repair' ? data.repair : undefined,
          ...serviceCompletion(data.mileage, data.laborCost, data.items),
        },
        include: serviceInclude,
      });
      await raiseCarMileage(tx, carId, data.mileage);
      return created;
    });

    const body: ServiceDetailsResponse = { service: serializeService(service) };
    res.status(201).json(body);
  } catch (err) {
    next(err);
  }
}

/** Создаёт несколько планов сразу. Уже запланированные работы с тем же пробегом пропускаются. */
export async function createServicePlans(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const car = await getOwnedCar(carId, req.user!.id);
    const { plans } = createPlanBatchSchema.parse(req.body);

    const current = await requireCurrentMileage(car);
    if (plans.some((plan) => plan.recommendedMileage < current)) {
      throw new HttpError(400, `Planned mileage cannot be less than ${current} km`);
    }

    const created = await prisma.$transaction(async (tx) => {
      const existing = await tx.serviceRecord.findMany({
        where: { carId, status: 'planned' },
        select: { title: true, recommendedMileage: true },
      });
      const seen = new Set(existing.map((plan) => planKey(plan.title, plan.recommendedMileage)));
      const fresh = plans.filter((plan) => {
        const key = planKey(plan.title, plan.recommendedMileage);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (fresh.length === 0) return [];

      return tx.serviceRecord.createManyAndReturn({
        data: fresh.map((plan) => ({
          carId,
          status: 'planned' as const,
          kind: 'maintenance' as const,
          title: plan.title,
          recommendedMileage: plan.recommendedMileage,
          notes: plan.notes ?? null,
        })),
      });
    });

    const body: ServicePlanBatchResponse = {
      services: created.map((plan) => serializeService({ ...plan, items: [], invoices: [] })),
    };
    res.status(201).json(body);
  } catch (err) {
    next(err);
  }
}

/** Закрывает план: та же запись становится выполненной, название и комментарий сохраняются. */
export async function completeService(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const serviceId = z.string().min(1).parse(req.params.serviceId);
    await getOwnedCar(carId, req.user!.id);

    const data = completeServiceSchema.parse(req.body);
    const existing = await prisma.serviceRecord.findFirst({
      where: { id: serviceId, carId },
    });

    if (!existing) {
      throw new HttpError(404, 'Service record not found');
    }

    const service = await prisma.$transaction(async (tx) => {
      // Условное обновление защищает от двойного закрытия одного плана.
      const { count } = await tx.serviceRecord.updateMany({
        where: { id: existing.id, status: 'planned' },
        data: { status: 'completed' },
      });
      if (count === 0) {
        throw new HttpError(409, 'Service is already completed');
      }

      const completed = await tx.serviceRecord.update({
        where: { id: existing.id },
        data: {
          kind: existing.kind ?? 'maintenance',
          ...serviceCompletion(data.mileage, data.laborCost, data.items),
        },
        include: serviceInclude,
      });
      await raiseCarMileage(tx, carId, data.mileage);
      return completed;
    });

    const body: ServiceDetailsResponse = { service: serializeService(service) };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function getService(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const serviceId = z.string().min(1).parse(req.params.serviceId);
    await getOwnedCar(carId, req.user!.id);

    const service = await prisma.serviceRecord.findFirst({
      where: { id: serviceId, carId },
      include: serviceInclude,
    });

    if (!service) {
      throw new HttpError(404, 'Service record not found');
    }

    const body: ServiceDetailsResponse = { service: serializeService(service) };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function updateService(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const serviceId = z.string().min(1).parse(req.params.serviceId);
    const car = await getOwnedCar(carId, req.user!.id);

    const existing = await prisma.serviceRecord.findFirst({
      where: { id: serviceId, carId },
    });

    if (!existing) {
      throw new HttpError(404, 'Service record not found');
    }

    if (req.body != null && typeof req.body === 'object' && 'items' in req.body) {
      throw new HttpError(400, 'Service items cannot be changed');
    }

    if (existing.status === 'planned' && req.body?.status !== 'completed') {
      const plan = updatePlanSchema.parse(req.body ?? {});
      // Просроченный план можно править, пока его пробег не меняется.
      if (plan.recommendedMileage != null && plan.recommendedMileage !== existing.recommendedMileage) {
        await assertPlannedMileage(car, plan.recommendedMileage);
      }

      const updated = await prisma.serviceRecord.update({
        where: { id: existing.id },
        data: plan,
        include: serviceInclude,
      });

      const planBody: ServiceDetailsResponse = { service: serializeService(updated) };
      res.json(planBody);
      return;
    }

    const data = updateServiceSchema.parse(req.body);

    if (existing.status === 'completed' && data.status === 'planned') {
      throw new HttpError(400, 'Completed service cannot be moved back to plan');
    }

    // Закрытие плана: status → completed требует факт. поля (уже в superRefine)
    if (data.status === 'completed' || existing.status === 'completed') {
      const nextStatus = data.status ?? existing.status;
      if (nextStatus === 'completed') {
        const mileage = data.mileage ?? existing.mileage;
        const cost = data.cost ?? (existing.cost == null ? null : toNumber(existing.cost));
        const performedAt = data.performedAt ?? existing.performedAt;

        if (mileage == null || cost == null || performedAt == null) {
          throw new HttpError(
            400,
            'Completed service requires mileage, cost and performedAt'
          );
        }
      }
    }

    const service = await prisma.$transaction(async (tx) => {
      const updated = await tx.serviceRecord.update({
        where: { id: existing.id },
        data,
        include: serviceInclude,
      });
      if (data.mileage != null) {
        await raiseCarMileage(tx, carId, data.mileage);
      }
      return updated;
    });

    const body: ServiceDetailsResponse = { service: serializeService(service) };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function deleteService(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const serviceId = z.string().min(1).parse(req.params.serviceId);
    await getOwnedCar(carId, req.user!.id);

    const existing = await prisma.serviceRecord.findFirst({
      where: { id: serviceId, carId },
    });

    if (!existing) {
      throw new HttpError(404, 'Service record not found');
    }

    const invoices = await prisma.serviceInvoice.findMany({ where: { serviceId: existing.id } });
    await prisma.serviceRecord.delete({ where: { id: existing.id } });
    await Promise.all(
      invoices.map((invoice) =>
        fs.unlink(serviceInvoiceAbsolutePath(carId, existing.id, invoice.filename)).catch(() => undefined),
      ),
    );
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

const MAX_SERVICE_INVOICES = 2;

async function removeUploadedInvoice(carId: string, serviceId: string, filename: string | undefined) {
  if (!filename) return;
  await fs.unlink(serviceInvoiceAbsolutePath(carId, serviceId, filename)).catch(() => undefined);
}

export async function createServiceInvoice(req: Request, res: Response, next: NextFunction) {
  const carId = typeof req.params.carId === 'string' ? req.params.carId : '';
  const serviceId = typeof req.params.serviceId === 'string' ? req.params.serviceId : '';

  try {
    await getOwnedCar(carId, req.user!.id);

    const file = req.file;
    if (!file) {
      throw new HttpError(400, 'Photo file is required (multipart field "photo")');
    }

    const service = await prisma.serviceRecord.findFirst({
      where: { id: serviceId, carId },
    });

    if (!service) {
      await removeUploadedInvoice(carId, serviceId, file.filename);
      throw new HttpError(404, 'Service record not found');
    }

    const count = await prisma.serviceInvoice.count({ where: { serviceId: service.id } });
    if (count >= MAX_SERVICE_INVOICES) {
      await removeUploadedInvoice(carId, serviceId, file.filename);
      throw new HttpError(400, 'A service can have at most 2 invoice photos');
    }

    const invoice = await prisma.serviceInvoice.create({
      data: {
        serviceId: service.id,
        filename: file.filename,
        originalName: file.originalname || null,
        mimeType: file.mimetype,
        size: file.size,
      },
    });

    const saved = await prisma.serviceInvoice.findMany({
      where: { serviceId: service.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (saved.length > MAX_SERVICE_INVOICES && !saved.slice(0, MAX_SERVICE_INVOICES).some((item) => item.id === invoice.id)) {
      await prisma.serviceInvoice.delete({ where: { id: invoice.id } });
      await removeUploadedInvoice(carId, serviceId, file.filename);
      throw new HttpError(400, 'A service can have at most 2 invoice photos');
    }

    res.status(201).json({ invoice: serializeInvoice(carId, invoice) });
  } catch (err) {
    next(err);
  }
}

export async function deleteServiceInvoice(req: Request, res: Response, next: NextFunction) {
  try {
    const carId = z.string().min(1).parse(req.params.carId);
    const serviceId = z.string().min(1).parse(req.params.serviceId);
    const invoiceId = z.string().min(1).parse(req.params.invoiceId);
    await getOwnedCar(carId, req.user!.id);

    const invoice = await prisma.serviceInvoice.findFirst({
      where: { id: invoiceId, serviceId, service: { carId } },
    });

    if (!invoice) {
      throw new HttpError(404, 'Invoice photo not found');
    }

    await prisma.serviceInvoice.delete({ where: { id: invoice.id } });
    await fs.unlink(serviceInvoiceAbsolutePath(carId, serviceId, invoice.filename)).catch(() => undefined);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}
