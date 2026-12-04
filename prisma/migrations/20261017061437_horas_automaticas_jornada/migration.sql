-- AlterTable
ALTER TABLE `registrodiario` ADD COLUMN `horaFin` DATETIME(3) NULL,
    ADD COLUMN `horaInicio` DATETIME(3) NULL,
    ADD COLUMN `horasJornada` DECIMAL(5, 2) NULL;
