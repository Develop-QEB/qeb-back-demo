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

-- 6) Códigos con el nombre del PDF (los landmarks no traen clave) y caras extra
--    numeradas en vez de letras inventadas. Respaldo previo: _bk1215b_inventarios.
--    Tamarindos queda como UNA ubicación (antes LM-TAM + LM-TAMF contaban 2).
UPDATE inventarios SET cto='TAMARINDOS', cara='A',  codigo_unico='TAMARINDOS-A',  codigo='TAMARINDOS-A'  WHERE codigo_unico='LM-TAM-A';
UPDATE inventarios SET cto='TAMARINDOS', cara='B',  codigo_unico='TAMARINDOS-B',  codigo='TAMARINDOS-B'  WHERE codigo_unico='LM-TAM-B';
UPDATE inventarios SET cto='TAMARINDOS', cara='C1', codigo_unico='TAMARINDOS-C1', codigo='TAMARINDOS-C1' WHERE codigo_unico='LM-TAMF-C';
UPDATE inventarios SET cto='TAMARINDOS', cara='C2', codigo_unico='TAMARINDOS-C2', codigo='TAMARINDOS-C2' WHERE codigo_unico='LM-TAMF-D';
UPDATE inventarios SET cto='SANTA-FE', cara='A', codigo_unico='SANTA-FE-A', codigo='SANTA-FE-A' WHERE codigo_unico='LM-SFE-A';
UPDATE inventarios SET cto='SANTA-FE', cara='B', codigo_unico='SANTA-FE-B', codigo='SANTA-FE-B' WHERE codigo_unico='LM-SFE-B';
-- BP-014 (6 caras) y MU-160 (muro triple): A..F / A..C → 1..6 / 1..3
-- (MySQL asigna de izquierda a derecha: primero codigo, que lee la letra vieja)
UPDATE inventarios SET codigo = CONCAT(cto, '-', ASCII(RIGHT(codigo_unico,1)) - 64),
       codigo_unico = codigo,
       cara = SUBSTRING_INDEX(codigo, '-', -1)
 WHERE cto IN ('BP-014','MU-160') AND RIGHT(codigo_unico,1) REGEXP '[A-F]';
