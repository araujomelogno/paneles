-- 0043 · El segmento de una consulta se calcula una vez
-- (D106, `PEDIDO_consultas_lentas`).
--
-- Ejecutar una consulta demográfica, pedir su composición y agregar su
-- audiencia recalculaban el segmento desde cero: tres pedidos, tres
-- resultados posibles (si entre uno y otro alguien se daba de baja o entraba
-- una carga, la audiencia agregada no era lo que se había visto) y, con la
-- consulta lenta, minutos y 503.
--
--   consulta_segmento               — los `id_persona` del segmento de una
--                                     ejecución, **en el orden del sorteo**
--                                     (`posicion`). Composición y agregar
--                                     audiencia leen esto y no recalculan.
--   consulta_ejecucion.segmento_total     — cuántas personas tenía.
--   consulta_ejecucion.segmento_vence_en  — hasta cuándo vale (2 horas por
--                                     defecto). Vencido, se recalcula una vez
--                                     y se avisa.
--
-- Es una caché de corta vida, no un vínculo de la persona:
--   · `on delete cascade` desde `persona`: la baja que borra a la persona la
--     saca de todos los segmentos guardados;
--   · no cuenta como «otra vida» al borrar una carga (`cargas_borrado.
--     _clasificar`): vence sola en horas;
--   · lo vencido se borra al guardar el siguiente (`segmento_guardado.guardar`),
--     sin proceso programado.
-- Vive en la bóveda —son `id_persona` de un segmento demográfico— y no tiene
-- `grant` para ningún consumidor externo.
--
-- No cambia datos. Re-ejecutable.

begin;

alter table consulta_ejecucion add column if not exists segmento_total int;
alter table consulta_ejecucion add column if not exists segmento_vence_en timestamptz;

comment on column consulta_ejecucion.segmento_total is
  'D106 — cuántas personas tenía el segmento guardado de esta ejecución '
  '(`consulta_segmento`). Nulo si no se guardó (una semántica).';
comment on column consulta_ejecucion.segmento_vence_en is
  'D106 — hasta cuándo valen las filas de `consulta_segmento`. Vencido, quien '
  'lo pide recalcula el segmento una vez y avisa.';

create index if not exists consulta_ejecucion_segmento_vence
  on consulta_ejecucion (segmento_vence_en)
  where segmento_vence_en is not null;

create table if not exists consulta_segmento (
  ejecucion_id uuid not null references consulta_ejecucion(id) on delete cascade,
  posicion     int  not null,
  id_persona   uuid not null references persona(id_persona) on delete cascade,
  primary key (ejecucion_id, posicion)
);

create index if not exists consulta_segmento_por_persona
  on consulta_segmento (id_persona);

comment on table consulta_segmento is
  'D106 — el segmento de una ejecución de consulta, en el orden del sorteo. '
  'Composición y agregar audiencia lo leen en lugar de recalcularlo. Caché de '
  'corta vida (`consulta_ejecucion.segmento_vence_en`): no es un vínculo de '
  'la persona y la baja la saca en cascada.';

revoke all on consulta_segmento from public;

-- ---------- La estimación de `f_atributo_persona` ---------------------
-- Desde la 0014 la función es `security definer`, y Postgres no expande en
-- línea una función así: la planifica como una caja con la estimación por
-- defecto, 1.000 filas. Devuelve una por persona y atributo (unas 37.000 con
-- 5.000 personas), y con 1.000 el planificador creía barato volver a
-- recorrerla por cada persona de un universo chico: una muestra de 200 tardaba
-- un segundo y la consulta demográfica, diez. El código ya no depende de esto
-- (la lee una vez: `demografia._condicion_atributos`,
-- `composicion._VALORES_UNA_VEZ`), pero los demás que la leen —la composición
-- de un panel, `v_demografia`, la superficie de COLOQUIO— planifican mejor
-- con un número del orden real. Sobrestimar es lo seguro: empuja a leerla
-- una vez. No cambia permisos ni resultados.
alter function f_atributo_persona(timestamptz) rows 100000;

commit;
