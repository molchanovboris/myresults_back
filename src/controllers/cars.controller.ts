import fs from 'fs/promises';

import type { Car } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

import { fetchStockCarImage } from '../lib/carimage';
import { createId } from '../lib/id';
import { prisma } from '../lib/prisma';
import type { CarDetailsResponse, CarImageResponse, CarListResponse, CarResponse, PublicCar } from '../types';
import { carUploadsDir, ensureDir, photoAbsolutePath, photoPublicUrl } from '../lib/uploads';
import { HttpError } from '../middleware/error';

const engineTypeSchema = z.enum(['gasoline', 'diesel', 'hybrid', 'electric']);
const transmissionSchema = z.enum(['automatic', 'robot', 'cvt', 'manual']);
const driveSchema = z.enum(['rear', 'front', 'awd']);

const createCarSchema = z.object({
  make: z.string().min(1),
  model: z.string().min(1),
  vin: z.string().min(11).max(17).optional(),
  year: z.coerce.number().int().min(1900).max(2100).optional(),
  color: z.string().min(1).optional(),
  nickname: z.string().min(1).optional(),
  mileage: z.coerce.number().int().min(0),
  engineType: engineTypeSchema,
  transmission: transmissionSchema,
  drive: driveSchema,
  displacement: z.coerce.number().min(0.2).max(10),
  power: z.coerce.number().int().min(30).max(5000),
});

const updateCarSchema = z
  .object({
    year: z.coerce.number().int().min(1900).max(2100).optional(),
    color: z.union([z.string().trim().min(1), z.null()]).optional(),
    nickname: z.union([z.string().trim().min(1), z.null()]).optional(),
    mileage: z.coerce.number().int().min(0).optional(),
  })
  .strict();

function publicCar(car: Car): PublicCar {
  const { imageFilename: _imageFilename, listImageFilename: _listImageFilename, ...rest } = car;
  return rest;
}

function imageResponse(car: Pick<Car, 'id' | 'imageFilename'>): CarImageResponse | null {
  return car.imageFilename ? { url: photoPublicUrl(car.id, car.imageFilename) } : null;
}

async function writeStockImage(
  car: { id: string; make: string; model: string; year: number; color: string | null },
  view: 'side-right' | 'front-3-4',
  previousFilename: string | null,
) {
  const stock = await fetchStockCarImage({
    make: car.make,
    model: car.model,
    year: car.year,
    color: car.color,
    view,
  });
  if (!stock) return null;

  const filename = `${createId()}${stock.extension}`;
  ensureDir(carUploadsDir(car.id));
  await fs.writeFile(photoAbsolutePath(car.id, filename), stock.buffer);
  if (previousFilename && previousFilename !== filename) {
    await fs.unlink(photoAbsolutePath(car.id, previousFilename)).catch(() => undefined);
  }
  return filename;
}

async function saveCarImage(car: {
  id: string;
  make: string;
  model: string;
  year: number | null;
  color: string | null;
  imageFilename: string | null;
  listImageFilename: string | null;
}): Promise<CarImageResponse | null> {
  if (car.year == null) return null;

  const source = { id: car.id, make: car.make, model: car.model, year: car.year, color: car.color };
  const [imageFilename, listImageFilename] = await Promise.all([
    writeStockImage(source, 'side-right', car.imageFilename),
    writeStockImage(source, 'front-3-4', car.listImageFilename),
  ]);
  if (!imageFilename && !listImageFilename) return null;

  await prisma.car.update({
    where: { id: car.id },
    data: {
      ...(imageFilename ? { imageFilename } : {}),
      ...(listImageFilename ? { listImageFilename } : {}),
    },
  });

  return imageFilename ? { url: photoPublicUrl(car.id, imageFilename) } : null;
}

async function listImageFor(car: Car): Promise<CarImageResponse | null> {
  if (car.listImageFilename) return imageResponse({ id: car.id, imageFilename: car.listImageFilename });
  if (car.year == null) return imageResponse(car);

  const filename = await writeStockImage(
    { id: car.id, make: car.make, model: car.model, year: car.year, color: car.color },
    'front-3-4',
    null,
  );
  if (!filename) return imageResponse(car);

  await prisma.car.update({
    where: { id: car.id },
    data: { listImageFilename: filename },
  });
  return { url: photoPublicUrl(car.id, filename) };
}

export async function listCars(req: Request, res: Response, next: NextFunction) {
  try {
    const cars = await prisma.car.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: 'desc' },
    });
    const body: CarListResponse = {
      cars: await Promise.all(
        cars.map(async (car) => ({ ...publicCar(car), image: await listImageFor(car) })),
      ),
    };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function createCar(req: Request, res: Response, next: NextFunction) {
  try {
    const data = createCarSchema.parse(req.body);
    const car = await prisma.car.create({
      data: {
        make: data.make,
        model: data.model,
        vin: data.vin?.toUpperCase(),
        year: data.year,
        color: data.color,
        nickname: data.nickname,
        mileage: data.mileage,
        engineType: data.engineType,
        transmission: data.transmission,
        drive: data.drive,
        displacement: data.displacement,
        power: data.power,
        userId: req.user!.id,
      },
    });

    const image = await saveCarImage(car);
    const stored = await prisma.car.findUniqueOrThrow({ where: { id: car.id } });
    const body: CarDetailsResponse = { car: publicCar(stored), image };
    res.status(201).json(body);
  } catch (err) {
    next(err);
  }
}

export async function getCar(req: Request, res: Response, next: NextFunction) {
  try {
    const id = z.string().min(1).parse(req.params.id);
    const car = await prisma.car.findFirst({
      where: { id, userId: req.user!.id },
    });

    if (!car) {
      throw new HttpError(404, 'Car not found');
    }

    const body: CarDetailsResponse = {
      car: publicCar(car),
      image: imageResponse(car),
    };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function updateCar(req: Request, res: Response, next: NextFunction) {
  try {
    const id = z.string().min(1).parse(req.params.id);
    const data = updateCarSchema.parse(req.body);
    const existing = await prisma.car.findFirst({
      where: { id, userId: req.user!.id },
    });

    if (!existing) {
      throw new HttpError(404, 'Car not found');
    }

    if (
      data.mileage != null &&
      existing.mileage != null &&
      data.mileage < existing.mileage
    ) {
      throw new HttpError(400, 'Mileage cannot be less than the current value');
    }

    const car = await prisma.car.update({
      where: { id: existing.id },
      data,
    });

    const colorChanged = data.color !== undefined && data.color !== existing.color;
    const image = colorChanged ? await saveCarImage(car) : undefined;
    const body: CarResponse = image ? { car: publicCar(car), image } : { car: publicCar(car) };
    res.json(body);
  } catch (err) {
    next(err);
  }
}

export async function deleteCar(req: Request, res: Response, next: NextFunction) {
  try {
    const id = z.string().min(1).parse(req.params.id);
    const existing = await prisma.car.findFirst({
      where: { id, userId: req.user!.id },
    });

    if (!existing) {
      throw new HttpError(404, 'Car not found');
    }

    await prisma.car.delete({ where: { id: existing.id } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}
