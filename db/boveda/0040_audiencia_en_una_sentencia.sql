-- 0040 · Agregar audiencia sin cortes ni duplicados (D100,
-- `specs/PEDIDO_agregar_audiencia_lento.md`).
--
-- El 02/12 agregar unos cientos de personas desde una consulta devolvió 502:
-- `encuestas.convocar` insertaba una participación por persona, un viaje a la
-- base por cada una, y el pedido se pasaba del tiempo. Los reintentos
-- agotaron las 25 conexiones de la bóveda. El código pasa a una sola
-- sentencia; esta migración agrega lo que necesita para que un reintento no
-- duplique y para que lo grande corra en segundo plano:
--
--   1. **`encuesta_audiencia_agregado.huella`** (R-AUD.2): la misma selección
--      (encuesta, vía, modo, semilla, personas) agregada dos veces —el
--      reintento de un pedido cortado— deja **un** registro. Único por
--      encuesta y huella; las filas anteriores quedan sin huella.
--   2. **`audiencia_trabajo`** (R-AUD.3): por encima del umbral, el agregado
--      corre como una tarea de Cloud Tasks. Es **una** tarea y **una**
--      transacción —o entran todas o ninguna (R-AUD.2)—, así que su avance es
--      el estado (encolado, procesando, terminado), no un porcentaje por
--      lotes. Uno activo por encuesta, y lo garantiza la base.
--
-- No cambia datos. Re-ejecutable.

begin;

alter table encuesta_audiencia_agregado add column if not exists huella text;
comment on column encuesta_audiencia_agregado.huella is
  'R-AUD.2 (D100) — sha256 de la selección (vía, modo, semilla y personas). '
  'Un reintento del mismo paso encuentra el registro y no lo duplica.';

create unique index if not exists encuesta_audiencia_agregado_huella
    on encuesta_audiencia_agregado (encuesta_id, huella) where huella is not null;

create table if not exists audiencia_trabajo (
  id            bigint generated always as identity primary key,
  encuesta_id   bigint      not null references encuesta(id) on delete cascade,
  huella        text        not null,
  estado        text        not null default 'encolado'
                  check (estado in ('encolado', 'procesando', 'terminado', 'fallido')),
  personas      int         not null,
  -- La selección congelada al pedirla: ids, vía, modo, semilla, definición.
  -- La tarea no vuelve a ejecutar la consulta.
  pedido        jsonb       not null,
  resultado     jsonb,
  error         text,
  actor_uid     text,
  actor_email   text,
  creado_en     timestamptz not null default now(),
  empezado_en   timestamptz,
  terminado_en  timestamptz
);

create unique index if not exists audiencia_trabajo_uno_activo_por_encuesta
    on audiencia_trabajo (encuesta_id) where estado in ('encolado', 'procesando');

comment on table audiencia_trabajo is
  'R-AUD.3 (D100) — un agregado de audiencia grande, en segundo plano: una '
  'tarea, una transacción. Lleva las personas congeladas; no tiene PII.';

alter table audiencia_trabajo enable row level security;
revoke all on audiencia_trabajo from public;

commit;
