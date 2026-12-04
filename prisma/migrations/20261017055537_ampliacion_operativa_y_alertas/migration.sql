-- AlterTable
ALTER TABLE `gasto` ADD COLUMN `alertaCombustible` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `diagnosticoIA` TEXT NULL,
    ADD COLUMN `esRepuesto` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `repuestoDetalle` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `registrodiario` ADD COLUMN `fotoTableroFinal` VARCHAR(191) NULL,
    ADD COLUMN `fotoTableroInicial` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `vehiculo` ADD COLUMN `consumoEsperado` DECIMAL(10, 2) NULL,
    ADD COLUMN `estadoOperativo` ENUM('EN_OBRA', 'EN_TALLER', 'PARADO', 'EN_RUTA') NOT NULL DEFAULT 'EN_OBRA',
    ADD COLUMN `fechaEstado` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `proposito` ENUM('ALQUILER', 'ADMINISTRACION_OBRA') NOT NULL DEFAULT 'ALQUILER',
    ADD COLUMN `ubicacionActual` VARCHAR(191) NULL;
