-- Métricas de audiencia (impactos, alcance, frecuencia) en el núcleo de QEB.
-- Aditivo: 6 columnas en inventarios + configuración + visibilidad por propuesta.
-- Ver src/services/audiencia.service.ts.

ALTER TABLE inventarios
  ADD COLUMN aud_impactos    INT UNSIGNED NULL,
  ADD COLUMN aud_alcance     INT UNSIGNED NULL,
  ADD COLUMN aud_frecuencia  DECIMAL(6,2) NULL,
  ADD COLUMN aud_nivel       ENUM('cara','ubicacion') NULL,
  ADD COLUMN aud_fuente      VARCHAR(120) NULL,
  ADD COLUMN aud_actualizado DATE NULL;

-- Configuración de audiencia del cliente (una fila por instalación).
CREATE TABLE IF NOT EXISTS audiencia_config (
  id                      INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  periodo_base            ENUM('mensual','catorcenal','semanal','diario') NOT NULL DEFAULT 'mensual',
  tratamiento_ubicacion   ENUM('ubicacion','dividir','cara') NOT NULL DEFAULT 'ubicacion',
  horas_operacion_digital DECIMAL(4,1) NOT NULL DEFAULT 24.0,
  spots_por_pantalla      INT NOT NULL DEFAULT 1,
  mostrar_en_compartir    TINYINT(1) NOT NULL DEFAULT 1,
  updated_at              DATETIME NULL
);

-- Interruptor "Mostrar métricas de audiencia" por propuesta (sin fila = default de audiencia_config).
CREATE TABLE IF NOT EXISTS propuesta_audiencia (
  propuesta_id INT NOT NULL PRIMARY KEY,
  mostrar      TINYINT(1) NOT NULL,
  usuario_id   INT NULL,
  updated_at   DATETIME NULL
);
