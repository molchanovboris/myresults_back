import type { Prisma } from '@prisma/client';

import { HttpError } from '../middleware/error';
import { prisma } from './prisma';

export const MAX_MILEAGE = 10_000_000;

/** Текущий пробег: максимум из пробега машины и выполненных записей сервиса. */
export async function getCurrentMileage(car: { id: string; mileage: number | null }) {
  const { _max } = await prisma.serviceRecord.aggregate({
    where: { carId: car.id, status: 'completed' },
    _max: { mileage: true },
  });

  if (car.mileage == null) return _max.mileage;
  if (_max.mileage == null) return car.mileage;
  return Math.max(car.mileage, _max.mileage);
}

export async function requireCurrentMileage(car: { id: string; mileage: number | null }) {
  const current = await getCurrentMileage(car);
  if (current == null) {
    throw new HttpError(400, 'Set the current mileage of the car first');
  }
  return current;
}

export async function assertPlannedMileage(car: { id: string; mileage: number | null }, planned: number) {
  const current = await requireCurrentMileage(car);
  if (planned < current) {
    throw new HttpError(400, `Planned mileage cannot be less than ${current} km`);
  }
}

/** Поднимает пробег машины до пробега выполненной записи, если он больше. */
export async function raiseCarMileage(tx: Prisma.TransactionClient, carId: string, mileage: number) {
  await tx.car.updateMany({
    where: { id: carId, OR: [{ mileage: null }, { mileage: { lt: mileage } }] },
    data: { mileage },
  });
}
