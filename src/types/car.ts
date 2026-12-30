import type { Car } from '@prisma/client';

export type PublicCar = Omit<Car, 'imageFilename' | 'listImageFilename'>;

export type CarImageResponse = {
  url: string;
};

export type CarListItem = PublicCar & {
  image: CarImageResponse | null;
};

export type CarListResponse = {
  cars: CarListItem[];
};

export type CarDetailsResponse = {
  car: PublicCar;
  image: CarImageResponse | null;
};

export type CarResponse = {
  car: PublicCar;
  image?: CarImageResponse | null;
};
