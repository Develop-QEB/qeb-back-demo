-- Demo SANKOFA: modo de tarifa por circuito (idea de Jos, 15-dic-2026).
--   'inventario' = sin tarifa de circuito; el costo es la suma de la tarifa de
--                  cada cara reservada (se recalcula al reservar/liberar).
--   'articulo'   = tarifa fija de un artículo del catálogo (formato con tarifa pareja).
--   NULL         = circuitos de antes (tarifa capturada a mano).
ALTER TABLE solicitudCaras ADD COLUMN modo_tarifa VARCHAR(12) NULL AFTER zona_mapa;
