-- Demo SANKOFA: tareas de facturación por ODC (17-dic-2026).
-- Una fila por ODC creada desde el detalle de campaña. Vincula la tarea de
-- facturación con la de seguimiento y guarda una copia del detalle, para que siga
-- visible si después se quitan circuitos o se cancela la ODC.
--   estatus: 'pendiente' | 'completada' (cuenta como facturada) | 'cancelada'
CREATE TABLE IF NOT EXISTS odc_tareas (
  id                   INT NOT NULL AUTO_INCREMENT,
  campania_id          INT NOT NULL,
  aps                  INT NOT NULL,
  tarea_odc_id         INT NULL,
  tarea_seguimiento_id INT NULL,
  estatus              VARCHAR(20) NOT NULL DEFAULT 'pendiente',
  notas                TEXT NULL,
  snapshot             LONGTEXT NULL,
  reservas_vigentes    INT NOT NULL DEFAULT 0,
  creado_por_id        INT NOT NULL,
  creado_por_nombre    VARCHAR(255) NOT NULL,
  completada_por       VARCHAR(255) NULL,
  completada_at        DATETIME NULL,
  cancelada_por        VARCHAR(255) NULL,
  cancelada_at         DATETIME NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_odc_campania_aps (campania_id, aps),
  KEY idx_odc_tarea (tarea_odc_id),
  KEY idx_odc_seguimiento (tarea_seguimiento_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
