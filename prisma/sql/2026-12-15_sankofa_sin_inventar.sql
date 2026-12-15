-- Demo SANKOFA, 15-dic-2026: quitar todo lo que no viene en el PDF/Excel del prospecto.
-- APLICADO en u658050396_DEMO. Respaldo previo: _bk1215_inventarios, _bk1215_espacio_inventario.
-- 1) No existe contraflujo: todas las caras quedan como 'Flujo' (el PDF solo nombra caras A/B/C).
UPDATE inventarios SET tipo_de_cara = 'Flujo';
-- 2) El Excel solo cotiza Periférico 2922 B1 y Alba 15 cara B: la otra cara queda sin tarifa.
UPDATE inventarios SET tarifa_publica = NULL WHERE codigo_unico IN ('MU-141-B2', 'MU-152-A');
-- 3) Tarifa piso: el Excel no la trae.
UPDATE inventarios SET tarifa_piso = NULL;
-- 4) NSE solo donde el PDF lo dice (Tamarindos y Santa Fe "ABC+", Arcos Bosques "NSE alto").
UPDATE inventarios SET nivel_socioeconomico =
  CASE WHEN cto IN ('LM-TAM','LM-TAMF','LM-SFE') THEN 'ABC+' WHEN cto = 'BP-003' THEN 'ALTO' ELSE NULL END;
-- 5) Spots y duración de las pantallas no vienen en el PDF: 1 espacio, sin duración.
DELETE e FROM espacio_inventario e JOIN inventarios i ON i.id = e.inventario_id WHERE e.numero_espacio > 1;
UPDATE inventarios SET total_espacios = 1, tiempo = NULL WHERE total_espacios > 1;
