# Despliegue — envíos trabados y la vista previa con un envío en curso

**Pedido:** `specs/PEDIDO_envios_trabados.md` (R-ENV.1 y R-ENV.2) ·
**Decisión:** D101
**Proyecto:** `gestion-paneles` · **Región:** `southamerica-east1`
**Precondición:** la bóveda al día hasta la **`0040`**, con el código de D100
desplegado.

**Qué cambia:**

| | Bóveda | Semántico | Secret Manager | `functions/.env` | Código |
|---|---|---|---|---|---|
| | **`0041`** (no cambia datos) | nada | nada | `TRABAJO_TRABADO_MINUTOS` (opcional, 35) | backend y frontend |

La `boveda/0041` crea **`ingesta_intervencion`**: quién reanudó o cerró a mano
un trabajo trabado, cuándo, qué lotes y en qué estado estaba.

**El comportamiento nuevo:**

- La vista previa de un mensaje con un envío en curso responde **200** con
  `envio_en_curso` (antes, 500).
- En el **último reintento** de Cloud Tasks, un lote que falla queda `fallido` y
  el trabajo se cierra «terminada con errores». Antes quedaba activo para
  siempre.
- Un reintento retoma un lote que quedó a mitad.
- Un trabajo activo sin progreso por más de 35 minutos se muestra
  **trabado**, con **Reanudar** y **Cerrar**, y las dos quedan registradas.

**Qué NO cambia:** ningún secreto, rol, `grant`, cola ni tope de conexiones; la
superficie de COLOQUIO. La batería tiene que seguir en **24 de 24**.

### Orden en una línea

proyecto fijado → **`VPC_CONNECTOR` exportado en esta terminal** → ver si hay
trabajos trabados hoy → respaldo de la bóveda → `boveda/0041` →
`verificar_esquema.py` → token de COLOQUIO y batería → `firebase deploy` →
**todas las funciones con el conector** → comprobaciones.

### Puntos de control

| # | Qué tiene que cumplirse | Paso | Si no se cumple |
|---|---|---|---|
| 1 | `VPC_CONNECTOR` exportado en **esta** terminal | 1 | No se despliega |
| 2 | Respaldo de la bóveda `SUCCESSFUL` | 3 | No se empieza |
| 3 | `verificar_esquema.py` sin faltantes | 5 | No se despliega |
| 4 | Batería de COLOQUIO en 24 de 24 | 6 | No se despliega |
| 5 | Las **cuatro** funciones con el conector | 8 | Se redespliega con `VPC_CONNECTOR` exportado |

---

## Paso 1 · Preparar la terminal — punto de control 1

```bash
setopt INTERACTIVE_COMMENTS        # macOS con zsh
export PROYECTO="gestion-paneles"
export REGION="southamerica-east1"
gcloud config set project "$PROYECTO"
gcloud config get-value project
git checkout main && git pull
ls db/boveda/0041_trabajos_trabados.sql
export VPC_CONNECTOR="paneles-conn"
echo "$VPC_CONNECTOR"
```

`gcloud config get-value project` tiene que decir **`gestion-paneles`**.
`VPC_CONNECTOR` se exporta **acá**, no en el `.zshrc`: hay varios proyectos.

## Paso 2 · ¿Hay trabajos trabados hoy?

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-boveda --port 5432 &
export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"
psql "$DSN_BOVEDA" -c "
  select t.id, t.destino_tipo, t.destino_id, t.estado, t.creado_en,
         greatest(t.creado_en, max(l.actualizado_en)) as ultimo_movimiento,
         count(*) filter (where l.estado = 'pendiente')  as pendientes,
         count(*) filter (where l.estado = 'procesando') as a_mitad
    from ingesta_trabajo t left join ingesta_lote l on l.trabajo_id = t.id
   where t.estado in ('encolada', 'procesando')
   group by t.id order by t.creado_en"
```

Lo que aparezca con un `ultimo_movimiento` de hace más de 35 minutos se va a ver
**trabado** apenas se despliegue. **No se cierra por SQL**: después del deploy
se reanuda o se cierra desde la pantalla (paso 9), y queda registrado.

## Paso 3 · Respaldo de la bóveda — punto de control 2

```bash
gcloud sql backups create --instance=paneles-boveda --project="$PROYECTO" \
  --description="antes de envíos trabados (boveda/0041)"
gcloud sql backups list --instance=paneles-boveda --project="$PROYECTO" --limit=1
```

`SUCCESSFUL`.

## Paso 4 · Aplicar `boveda/0041`

```bash
psql "$DSN_BOVEDA" -v ON_ERROR_STOP=1 -f db/boveda/0041_trabajos_trabados.sql
```

Una transacción; termina en `COMMIT`. Re-ejecutable.

## Paso 5 · Verificar el esquema — punto de control 3

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-semantica --port 5433 &
export DSN_SEMANTICA="$(scripts/dsn_local.sh semantica)"
python3 scripts/verificar_esquema.py --pii
```

Sin la `0041` nombra `ingesta_intervencion`. Con ella, **nada**.

## Paso 6 · Token de COLOQUIO y su batería — punto de control 4

```bash
source scripts/token_coloquio.sh
python3 scripts/verificar_coloquio.py
```

**24 de 24**.

## Paso 7 · Desplegar

En la **misma terminal** del paso 1:

```bash
firebase deploy --only functions,hosting --project="$PROYECTO"
```

## Paso 8 · Todas las funciones con el conector — punto de control 5

```bash
for f in api procesaringesta procesarconsulta whatsappwebhook; do
  printf '%-18s ' "$f"
  gcloud functions describe "$f" --region="$REGION" --project="$PROYECTO" \
    --format='value(serviceConfig.vpcConnector)'
done
```

Las **cuatro** tienen que nombrar
`projects/gestion-paneles/locations/southamerica-east1/connectors/paneles-conn`.
Si alguna sale vacía, exportar `VPC_CONNECTOR` y volver al paso 7.

## Paso 9 · Comprobaciones en la aplicación

- [ ] Si el paso 2 mostró un **envío** trabado: en la encuesta, **Enviar…** de
      ese mensaje. La vista previa abre (sin 500) y dice *«no avanza desde …»*
      con **Reanudar lo que falta** y **Cerrarlo**.
  - Reanudar si se quiere completar el mismo envío: no le repite el mensaje a
    nadie que lo tenga.
  - Cerrar si se prefiere relanzar con «No enviado aún».
- [ ] Una **carga** trabada: al abrir su seguimiento, la barra se detiene y
      ofrece lo mismo.
- [ ] Lo que se hizo quedó registrado:

```bash
psql "$DSN_BOVEDA" -c "select trabajo_id, accion, lotes, estado_anterior, actor_email, creado_en
                         from ingesta_intervencion order by creado_en desc limit 10"
```

- [ ] Un envío nuevo de prueba (a pocas personas) termina normalmente: sin
      intervenciones.

---

## Qué mirar después

**Lotes que agotaron los reintentos** (antes dejaban el trabajo activo):

```bash
gcloud functions logs read procesaringesta --region="$REGION" --limit=200 | grep "agotó los reintentos"
```

**Trabajos que se cerraron o reanudaron a mano:**

```sql
select i.trabajo_id, t.destino_tipo, i.accion, i.actor_email, i.creado_en
  from ingesta_intervencion i join ingesta_trabajo t on t.id = i.trabajo_id
 order by i.creado_en desc limit 20;
```

Si son frecuentes, la causa está antes: conexiones (D100) o la cola.

---

## Costos

**US$ 0.** Lo único con costo son los mensajes de WhatsApp que se reenvíen, a la
tarifa de Meta. Reanudar no le repite el mensaje a nadie, así que no se paga dos
veces el mismo.

---

## Pruebas

```bash
source scripts/pg_pruebas.sh
cd functions && python3 -m pytest -q
```

- `tests/test_pedido_envios_trabados.py`:
  - la vista previa con un envío activo responde 200 con `envio_en_curso`;
  - ningún lector de `trabajo_activo` usa la clave `id`;
  - el lote que agota los reintentos cierra el trabajo «con errores»;
  - un reintento retoma el lote que quedó a mitad;
  - sin progreso se ve trabado, con sus acciones, también en la vista previa;
  - reanudar no le repite el mensaje a nadie (diez destinatarios, diez
    mensajes) y queda registrado;
  - cerrar deja el trabajo con errores y libera el mensaje;
  - intervenir un envío es de quien envía.
- `tests/test_pantallas_envios_trabados.py` (Chromium):
  - la vista previa de un envío trabado, con sus dos botones;
  - reanudar hasta el resumen;
  - cerrar con confirmación, que vuelve a la vista previa ya libre.

---

## Volver atrás

**El código:** desplegar la versión anterior (con `VPC_CONNECTOR` exportado y
el paso 8). Vuelven el 500 de la vista previa y el riesgo de un trabajo activo
para siempre. La tabla de la `0041` queda y no molesta.
