-- 0041 · Envíos e ingestas trabados (D101, `specs/PEDIDO_envios_trabados.md`).
--
-- El 02/12 el envío del mensaje 12 (trabajo 40) quedó «procesando» para
-- siempre: durante el agotamiento de conexiones sus lotes no pudieron ni
-- conectarse, Cloud Tasks agotó los reintentos y nadie cerró el trabajo. Con
-- un trabajo activo, el índice de la 0029 bloquea ese mensaje para siempre.
-- Se cerró por SQL, sin dejar rastro.
--
-- Desde ahora un trabajo sin progreso se muestra **trabado**, con dos
-- acciones —reanudar los lotes que faltan o cerrarlo— que hace una persona
-- desde la pantalla. Esta tabla es el registro de cada una: quién, cuándo,
-- qué trabajo, qué lotes y en qué estado estaba. No tiene PII.
--
-- No cambia datos. Re-ejecutable.

begin;

create table if not exists ingesta_intervencion (
  id               bigint generated always as identity primary key,
  trabajo_id       bigint      not null references ingesta_trabajo(id) on delete cascade,
  accion           text        not null check (accion in ('reanudar', 'cerrar')),
  -- Los lotes que tocó: los pendientes y los que habían quedado a mitad.
  lotes            int[]       not null default '{}',
  estado_anterior  text        not null,
  -- Desde cuándo no avanzaba, como lo vio quien intervino.
  sin_progreso_desde timestamptz,
  actor_uid        text,
  actor_email      text,
  creado_en        timestamptz not null default now()
);

create index if not exists ingesta_intervencion_por_trabajo
    on ingesta_intervencion (trabajo_id, creado_en);

comment on table ingesta_intervencion is
  'R-ENV.2 (D101) — quién reanudó o cerró a mano un trabajo trabado (una '
  'ingesta o un envío sin progreso), cuándo y qué lotes tocó.';

alter table ingesta_intervencion enable row level security;
revoke all on ingesta_intervencion from public;

commit;
