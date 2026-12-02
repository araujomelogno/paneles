# Despliegue — agregar audiencia sin cortes y conexiones de la bóveda

**Pedido:** `specs/PEDIDO_agregar_audiencia_lento.md` (R-AUD.1 a R-AUD.4) ·
**Decisión:** D100
**Proyecto:** `gestion-paneles` · **Región:** `southamerica-east1`
**Precondición:** la bóveda al día hasta la **`0039`**, con el código de D99
desplegado.

**Qué cambia:**

| | Bóveda | Semántico | Secret Manager | `functions/.env` | Variables del deploy | Código |
|---|---|---|---|---|---|---|
| | **`0040`** (no cambia datos) | nada | nada | `AUDIENCIA_DIFERIDA_DESDE` (opcional) | el presupuesto de conexiones (opcional) | backend y frontend; `api` y `whatsappwebhook` con tope de instancias y concurrencia |

La `boveda/0040`:

1. agrega **`encuesta_audiencia_agregado.huella`** con un índice único por
   encuesta, para que un reintento no duplique el registro;
2. crea **`audiencia_trabajo`**: el agregado grande, en segundo plano.

**Lo que cambia en las funciones:**

- **`api`** tiene ahora `max_instances = 3`, `concurrency = 3` y `cpu = 1`:
  como mucho **9 pedidos a la vez**, que son 9 conexiones a la bóveda. Antes no
  tenía tope.
- **`whatsappwebhook`**: `max_instances = 2`, `concurrency = 1`.
- **Toda conexión** se abre con tiempo máximo de conexión (10 s), de sentencia
  (50 s en `api`, 10 min en las tareas) y de transacción quieta. Lleva su
  nombre: `paneles-api` o `paneles-tarea` en `pg_stat_activity`.

**El presupuesto:** 9 (`api`) + 2 (webhook) + 3 (`procesaringesta`) + 2
(`procesarconsulta`) = **16** conexiones de paneles. La bóveda tiene 25, de las
que 3 son del superusuario; quedan 6 para COLOQUIO y una consola.

**Qué NO cambia:** ningún secreto, rol, `grant` ni cola; la superficie de
COLOQUIO; el tamaño de la instancia (no hace falta pasar a `db-g1-small`). La
batería tiene que seguir en **24 de 24**.

### Orden en una línea

proyecto fijado → **`VPC_CONNECTOR` exportado en esta terminal** → ver las
conexiones de hoy → **respaldo de la bóveda** → `boveda/0040` →
`verificar_esquema.py` → token de COLOQUIO y batería → `firebase deploy` →
**todas las funciones con el conector y los topes** → `pg_stat_activity` →
comprobaciones.

### Puntos de control

| # | Qué tiene que cumplirse | Paso | Si no se cumple |
|---|---|---|---|
| 1 | `VPC_CONNECTOR` exportado en **esta** terminal | 1 | No se despliega: las funciones quedarían sin llegar a la base |
| 2 | Respaldo de la bóveda `SUCCESSFUL` | 3 | No se empieza |
| 3 | `verificar_esquema.py` sin faltantes | 5 | No se despliega |
| 4 | Batería de COLOQUIO en 24 de 24 | 6 | No se despliega |
| 5 | Las **cuatro** funciones con el conector, y `api` con sus topes | 8 | Se redespliega con `VPC_CONNECTOR` exportado |

---

## Paso 1 · Preparar la terminal — punto de control 1

```bash
setopt INTERACTIVE_COMMENTS        # macOS con zsh
export PROYECTO="gestion-paneles"
export REGION="southamerica-east1"
gcloud config set project "$PROYECTO"
gcloud config get-value project
git checkout main && git pull
ls db/boveda/0040_audiencia_en_una_sentencia.sql
```

`gcloud config get-value project` tiene que decir **`gestion-paneles`**.

**`VPC_CONNECTOR` se exporta acá, en esta terminal**, y no en el `.zshrc`: hay
varios proyectos, y un valor viejo en el `.zshrc` despliega con el conector de
otro.

```bash
export VPC_CONNECTOR="paneles-conn"
echo "$VPC_CONNECTOR"
```

El presupuesto de conexiones también se lee **al desplegar**. Los valores por
defecto son los del cuadro de arriba; exportar solo para cambiarlos, y nunca
sin bajar otro:

```bash
# export API_MAX_INSTANCIAS=3
# export API_CONCURRENCIA=3
# export WEBHOOK_MAX_INSTANCIAS=2
# export TAREAS_EN_PARALELO=3
# export CONSULTA_TAREAS_EN_PARALELO=2
```

## Paso 2 · Ver las conexiones de hoy

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-boveda --port 5432 &
export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"
psql "$DSN_BOVEDA" -c "show max_connections"
psql "$DSN_BOVEDA" -c "
  select usename, application_name, state, count(*),
         max(now() - state_change) as la_mas_vieja
    from pg_stat_activity where datname = current_database()
   group by 1, 2, 3 order by 4 desc"
```

`max_connections` = 25. Si quedaron conexiones de paneles `idle in
transaction` de hace mucho (restos de pedidos cortados), se pueden cerrar.
**Solo las de paneles**, y mirando antes:

```bash
psql "$DSN_BOVEDA" -c "
  select pid, usename, state, now() - state_change as quieta
    from pg_stat_activity
   where datname = current_database() and usename = 'paneles_app'
     and state = 'idle in transaction' and now() - state_change > interval '10 minutes'"
# psql "$DSN_BOVEDA" -c "select pg_terminate_backend(<pid>)"
```

El usuario de paneles en la bóveda puede tener otro nombre en tu instalación:
el de `DSN_BOVEDA`. Con el código nuevo, la base cierra sola esas conexiones.

## Paso 3 · Respaldo de la bóveda — punto de control 2

```bash
gcloud sql backups create --instance=paneles-boveda --project="$PROYECTO" \
  --description="antes de agregar audiencia en una sentencia (boveda/0040)"
gcloud sql backups list --instance=paneles-boveda --project="$PROYECTO" --limit=1
```

`SUCCESSFUL`. La `0040` no cambia datos, pero **sin respaldo confirmado no se
empieza**.

## Paso 4 · Aplicar `boveda/0040`

```bash
psql "$DSN_BOVEDA" -v ON_ERROR_STOP=1 -f db/boveda/0040_audiencia_en_una_sentencia.sql
```

Una transacción; termina en `COMMIT`. Re-ejecutable.

## Paso 5 · Verificar el esquema — punto de control 3

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-semantica --port 5433 &
export DSN_SEMANTICA="$(scripts/dsn_local.sh semantica)"
python3 scripts/verificar_esquema.py --pii
```

Sin la `0040` nombra `encuesta_audiencia_agregado.huella` y
`audiencia_trabajo`. Con ella, **nada**.

## Paso 6 · Token de COLOQUIO y su batería — punto de control 4

```bash
source scripts/token_coloquio.sh
python3 scripts/verificar_coloquio.py
```

**24 de 24**.

## Paso 7 · Desplegar

En la **misma terminal** del paso 1 (con `VPC_CONNECTOR` exportado):

```bash
firebase deploy --only functions,hosting --project="$PROYECTO"
```

## Paso 8 · Todas las funciones con el conector y los topes — punto de control 5

```bash
for f in api procesaringesta procesarconsulta whatsappwebhook; do
  printf '%-18s ' "$f"
  gcloud functions describe "$f" --region="$REGION" --project="$PROYECTO" \
    --format='value(serviceConfig.vpcConnector, serviceConfig.maxInstanceCount, serviceConfig.maxInstanceRequestConcurrency)'
done
```

Las **cuatro** tienen que nombrar el conector
(`projects/gestion-paneles/locations/southamerica-east1/connectors/paneles-conn`).
`api` tiene que decir **3** instancias y **3** de concurrencia, y
`whatsappwebhook` **2** y **1**. Si alguna no tiene el conector: el
`VPC_CONNECTOR` no estaba exportado en esa terminal; exportarlo y volver al
paso 7.

La concurrencia de las colas:

```bash
gcloud tasks queues describe procesaringesta --location="$REGION" \
  --format='value(rateLimits.maxConcurrentDispatches)'
gcloud tasks queues describe procesarconsulta --location="$REGION" \
  --format='value(rateLimits.maxConcurrentDispatches)'
```

**3** y **2**.

## Paso 9 · Las conexiones, con la cola trabajando

Con una ingesta o un envío en curso (la cola saturada), y la aplicación en uso:

```bash
psql "$DSN_BOVEDA" -c "
  select application_name, count(*) from pg_stat_activity
   where datname = current_database() and application_name like 'paneles-%'
   group by 1"
```

`paneles-tarea` ≤ **5** (3 + 2) y `paneles-api` ≤ **11** (9 de `api` + 2 del
webhook). En total, **16 como mucho**.

## Paso 10 · Comprobaciones en la aplicación

- [ ] Una consulta demográfica de **unos cientos** de personas, **Agregar a la
      encuesta** → «todo el segmento»: termina en segundos.
- [ ] Volver a apretar lo mismo: dice *«Esta misma selección ya se había
      agregado»* y la tabla de pasos de la encuesta no tiene un paso de más.
- [ ] (Si hay una consulta de más de 2.000) el agregado muestra *En cola →
      Agregando → Terminado* y el resumen de siempre.

---

## Qué mirar después

**Errores de base saturada o de tiempo** en el log de `api`:

```bash
gcloud functions logs read api --region="$REGION" --limit=200 | grep -E "base_ocupada|tiempo_agotado"
```

Alguno aislado es normal (un pico). Si son frecuentes, el presupuesto quedó
corto: subirlo exige pasar la bóveda a `db-g1-small` (unas 50 conexiones,
alrededor de **US$ 24 más por mes**).

**Agregados en segundo plano que fallaron:**

```sql
select id, encuesta_id, personas, error, creado_en from audiencia_trabajo
 where estado = 'fallido' order by creado_en desc limit 10;
```

Ninguno dejó personas a medias; se pueden reintentar desde la consulta.

---

## Costos

**US$ 0.** Son cambios de código y una migración chica. Los topes de `api`
pueden hacer que, en un pico, un pedido espere unos segundos a que se libere un
lugar: es el costo de no agotar la base.

---

## Pruebas

```bash
source scripts/pg_pruebas.sh
cd functions && python3 -m pytest -q
```

- `tests/test_pedido_agregar_audiencia.py`:
  - **1.000 personas** desde una consulta demográfica en menos de 5 s;
  - las sentencias de `convocar`, de las respuestas importadas y del panel
    desde una consulta **no crecen con las personas**;
  - los canales en bloque no reactivan a quien revocó;
  - un fallo a mitad no deja participaciones, registro ni cambio de estado;
  - el reintento del mismo paso no duplica el registro;
  - el agregado grande en segundo plano, todo o nada, y el que falla no deja a
    nadie;
  - cada conexión con sus tiempos y su nombre, visibles en `pg_stat_activity`;
  - una sentencia cortada y la base sin conexiones vuelven como 503 con su
    mensaje;
  - el presupuesto no pasa del tope, y `main.py` despliega con él.
- `tests/test_pantallas_agregar_audiencia.py` (Chromium): el agregado grande se
  sigue hasta el resultado, y un 502 se explica.

---

## Volver atrás

**El código:** desplegar la versión anterior (también con `VPC_CONNECTOR`
exportado, y verificando el paso 8). Vuelve el bucle y, con él, el riesgo del
02/12: evitar agregados de cientos de personas mientras tanto. La `0040` queda:
el código anterior no escribe la huella (es opcional) ni usa
`audiencia_trabajo`.

**Antes**, que no haya un agregado en segundo plano en curso (el código
anterior leería su tarea como un lote de ingesta):

```sql
select id, estado from audiencia_trabajo where estado in ('encolado', 'procesando');
```
