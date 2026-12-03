-- 0042 · Consultas más expresivas y seguimiento de los mensajes
-- (D102 a D105, `specs/SPEC_consultas_y_seguimiento_de_mensajes.md`).
--
-- Lo que el equipo de campo necesitaba para seguir lo que mandó y corregir
-- sobre la marcha:
--
--   envio.error_codigo     — R-SEG.2: el código de Meta de un envío fallido.
--                            El texto (`error`) sirve para leer uno; el código
--                            es lo que permite agruparlos por motivo y
--                            traducirlos («el número no tiene WhatsApp»).
--   envio_prueba           — R-SEG.4: un envío a un número de prueba. No es
--                            una persona, así que no cabe en `envio`
--                            (`id_persona` es obligatorio) y no debe caber: si
--                            entrara como persona aparecería en composiciones,
--                            consultas y fatiga.
--   celular_sin_whatsapp   — P1: Meta dijo que ese número no tiene WhatsApp.
--                            Excluye a la persona de los envíos siguientes por
--                            WhatsApp mientras siga con ese mismo número.
--   envio_exportacion      — R-SEG.2: cada CSV de los destinatarios de un
--                            lanzamiento. Lleva celulares: queda registrado.
--
-- No cambia datos. Re-ejecutable.

begin;

-- ---------- 1 · El código de Meta de cada envío ------------------------

alter table envio add column if not exists error_codigo text;

comment on column envio.error_codigo is
  'R-SEG.2 (D104) — el código de error de Meta (131026, 131049…) de un envío '
  'fallido, al enviar o por el webhook. Es lo que agrupa los fallidos por '
  'motivo; `error` es el texto tal como llegó.';

-- La vista por envío (R-SEG.2) lista los destinatarios de un lanzamiento.
create index if not exists envio_por_trabajo on envio (trabajo_id);

-- ---------- 2 · R-SEG.4 · Los envíos de prueba --------------------------

create table if not exists envio_prueba (
  id                  bigint generated always as identity primary key,
  encuesta_mensaje_id bigint      not null references encuesta_mensaje(id) on delete cascade,
  -- El número de prueba, en E.164. No es un panelista: es el teléfono de
  -- quien prueba la plantilla.
  celular             text        not null,
  -- Lo que va en los parámetros de nombre, si se pidió uno.
  nombre              text,
  actor_uid           text,
  actor_email         text,
  enviado_en          timestamptz not null default now(),
  estado              text        not null
                        check (estado in ('aceptado', 'fallido', 'entregado', 'leido')),
  id_mensaje_meta     text,
  error               text,
  error_codigo        text,
  actualizado_en      timestamptz not null default now()
);

-- El tope diario se cuenta por mensaje y por fecha.
create index if not exists envio_prueba_por_mensaje
    on envio_prueba (encuesta_mensaje_id, enviado_en desc);
-- El webhook de Meta lo encuentra por acá, igual que a `envio`.
create unique index if not exists envio_prueba_id_mensaje_meta_unico
    on envio_prueba (id_mensaje_meta) where id_mensaje_meta is not null;

comment on table envio_prueba is
  'R-SEG.4 (D105) — envíos de un mensaje a un número de prueba. No crean '
  'persona, participación ni convocatoria; el botón lleva un valor de prueba '
  'fijo, nunca un id_persona; no cuentan en los contadores ni en los '
  'públicos. Tope por mensaje y por día.';

-- ---------- 3 · P1 · Números sin WhatsApp -------------------------------

create table if not exists celular_sin_whatsapp (
  id_persona   uuid        not null references persona(id_persona) on delete cascade,
  -- El número al que Meta no pudo entregar, en E.164. La marca vale mientras
  -- la persona siga con ese número: si lo cambia, deja de excluirla sola.
  celular      text        not null,
  error_codigo text,
  envio_id     bigint      references envio(id) on delete set null,
  detectado_en timestamptz not null default now(),
  primary key (id_persona, celular)
);

comment on table celular_sin_whatsapp is
  'P1 (D104) — Meta informó que el celular de la persona no tiene WhatsApp '
  '(código 131026). Excluye a la persona de los envíos siguientes por '
  'WhatsApp mientras conserve ese número; una entrega posterior la borra. '
  'La baja se la lleva (cascade).';

-- ---------- 4 · R-SEG.2 · Las exportaciones de un lanzamiento -----------

create table if not exists envio_exportacion (
  id                  bigint generated always as identity primary key,
  creado_en           timestamptz not null default now(),
  actor_uid           text,
  actor_email         text,
  encuesta_mensaje_id bigint      references encuesta_mensaje(id) on delete set null,
  trabajo_id          bigint,
  filtro              jsonb       not null default '{}'::jsonb,
  filas               int         not null,
  -- Si el CSV llevó los celulares completos o enmascarados.
  celular_completo    boolean     not null
);

comment on table envio_exportacion is
  'R-SEG.2 (D104) — quién exportó los destinatarios de un lanzamiento, con '
  'qué filtro, cuántas filas y si con los celulares completos.';

-- ---------- 5 · Seguridad ------------------------------------------------

alter table envio_prueba         enable row level security;
alter table celular_sin_whatsapp enable row level security;
alter table envio_exportacion    enable row level security;

revoke all on envio_prueba, celular_sin_whatsapp, envio_exportacion from public;

commit;
