-- CreateEnum
CREATE TYPE "EngineType" AS ENUM ('gasoline', 'diesel', 'hybrid', 'electric');

-- CreateEnum
CREATE TYPE "Transmission" AS ENUM ('automatic', 'robot', 'cvt', 'manual');

-- CreateEnum
CREATE TYPE "DriveType" AS ENUM ('rear', 'front', 'awd');

-- AlterTable
ALTER TABLE "Car" ADD COLUMN "engineType" "EngineType",
ADD COLUMN "transmission" "Transmission",
ADD COLUMN "drive" "DriveType",
ADD COLUMN "displacement" DOUBLE PRECISION,
ADD COLUMN "power" INTEGER;
