# Despliegue — consultas, composición y agregar audiencia sin esperas

**Pedido:** `PEDIDO_consultas_lentas` (R-LEN.1 a R-LEN.6) · **Decisión:** D106
**Proyecto:** `gestion-paneles` · **Región:** `southamerica-east1`
**Precondición:** la bóveda al día hasta la **`0042`**, con el código de
D102 a D105 desplegado.

**Qué cambia:**

| | Bóveda | Semántico | Secret Manager | `functions/.env` | Código |
|---|---|---|---|---|---|
| | **`0043`** (no cambia datos) | nada | nada | `CONSULTA_SEGMENTO_VIGENCIA_MIN` (opcional, 120) | backend y frontend |

La `boveda/0043` agrega:

- **`consulta_segmento`**: los `id_persona` del segmento de una ejecución, en
  el orden del sorteo. Caché de corta vida (2 horas): `on delete cascade`
  desde `persona` (la baja la saca) y desde `consulta_ejecucion`; lo vencido
  se borra al guardar el siguiente.
- **`consulta_ejecucion.segmento_total`** y **`segmento_vence_en`**.
- **`alter function f_atributo_persona(timestamptz) rows 100000`**: solo la
  estimación del planificador. No cambia permisos ni resultados.

**El comportamiento nuevo:**

- La consulta demográfica evalúa el segmento **una vez**, leyendo
  `f_atributo_persona` una sola vez para todos los criterios de atributo.
  Antes la recorría entera **por cada persona** (el plan lo muestra:
  `loops=4728`): de ahí los 7 a 37 s y los 503.
- La ejecución guarda su segmento; **Composición** y **Agregar audiencia** lo
  leen en lugar de recalcularlo. Pasadas 2 horas se recalcula una vez y la
  pantalla lo avisa.
- La pantalla de Composición deja **un** pedido en curso (cancela el anterior
  y espera 400 ms a que se dejen de cambiar los controles), muestra cuánto
  lleva, y si falla o pasan 55 s dice por qué y ofrece **Reintentar**.
- Cada pedido deja en el log sus tiempos por etapa: `[tiempos] consulta`,
  `[tiempos] composicion` y `[tiempos] audiencia` (números y nombres de etapa,
  nunca personas).

**Qué NO cambia:** ningún secreto, rol, `grant`, cola ni tope de conexiones; la
superficie de COLOQUIO (la tabla nueva no tiene `grant` para `coloquio_app`).
La batería tiene que seguir en **24 de 24**.

**Costo.** US$ 0. La tabla nueva guarda a lo sumo los segmentos de las
consultas de las últimas 2 horas.

### Orden en una línea

proyecto fijado → **`VPC_CONNECTOR` exportado en esta terminal** → respaldo de
la bóveda → definición de la encuesta 46 → `boveda/0043` → `verificar_esquema.py` →
token de COLOQUIO y batería → `firebase deploy` → **todas las funciones con el
conector** → **medición «después»** y comprobaciones.

### Puntos de control

| # | Qué tiene que cumplirse | Paso | Si no se cumple |
|---|---|---|---|
| 1 | `VPC_CONNECTOR` exportado en **esta** terminal | 1 | No se despliega |
| 2 | Respaldo de la bóveda `SUCCESSFUL` | 2 | No se empieza |
| 3 | `verificar_esquema.py` sin faltantes | 5 | No se despliega |
| 4 | Batería de COLOQUIO en 24 de 24 | 6 | No se despliega |
| 5 | Las **cuatro** funciones con el conector | 8 | Se redespliega con `VPC_CONNECTOR` exportado |
| 6 | Encuesta 46: consulta < 2 s, composición < 3 s, agregar < 5 s | 9 | Se pega el `[tiempos]` en el PR y se revisa la etapa que se pasa |

---

## Paso 1 · Preparar la terminal — punto de control 1

```bash
setopt INTERACTIVE_COMMENTS        # macOS con zsh
export PROYECTO="gestion-paneles"
export REGION="southamerica-east1"
gcloud config set project "$PROYECTO"
gcloud config get-value project
git checkout main && git pull
ls db/boveda/0043_segmento_de_la_ejecucion.sql scripts/medir_consultas_lentas.py
export VPC_CONNECTOR="paneles-conn"
echo "$VPC_CONNECTOR"
```

`gcloud config get-value project` tiene que decir **`gestion-paneles`**.

## Paso 2 · Respaldo de la bóveda — punto de control 2

```bash
gcloud sql backups create --instance=paneles-boveda --project="$PROYECTO" \
  --description="antes de consultas lentas (boveda/0043)"
gcloud sql backups list --instance=paneles-boveda --project="$PROYECTO" --limit=1
```

`SUCCESSFUL`.

## Paso 3 · Abrir la bóveda y comprobar la definición de la encuesta 46

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-boveda --port 5432 &
export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"
psql "$DSN_BOVEDA" -c "select id, via, modo, creado_en, definicion is not null as con_definicion
                         from encuesta_audiencia_agregado where encuesta_id = 46 order by id"
```

El script del paso 9 mide con la última definición **con** `con_definicion`.
Si no hay ninguna, guardar la que muestra «Revisar consulta» en un archivo y
pasarla con `--definicion archivo.json`.

No hay medición «antes» con el script: mide el código nuevo. El «antes» es lo
que registró producción (de 7 a 37 s por consulta, 503 a los 50–70 s en la
composición) y los planes de la base de prueba que están en el PR.

## Paso 4 · Aplicar `boveda/0043`

```bash
psql "$DSN_BOVEDA" -v ON_ERROR_STOP=1 -f db/boveda/0043_segmento_de_la_ejecucion.sql
```

Una transacción; termina en `COMMIT`. Re-ejecutable. No cambia datos.

## Paso 5 · Verificar el esquema — punto de control 3

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-semantica --port 5433 &
export DSN_SEMANTICA="$(scripts/dsn_local.sh semantica)"
python3 scripts/verificar_esquema.py --pii
```

Sin la `0043` nombra `consulta_ejecucion.segmento_total`,
`consulta_ejecucion.segmento_vence_en` y `consulta_segmento`. Con ella,
**nada**.

## Paso 6 · Token de COLOQUIO y su batería — punto de control 4

```bash
source scripts/token_coloquio.sh
python3 scripts/verificar_coloquio.py
```

**24 de 24**. `consulta_segmento` no tiene `grant` para `coloquio_app` y el
`alter function … rows` no toca permisos.

## Paso 7 · Desplegar

Opcional, en `functions/.env` (no es un secreto; sin ella vale 120):

```
CONSULTA_SEGMENTO_VIGENCIA_MIN=120
```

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

## Paso 9 · Medición «después» — punto de control 6

**El script**, en la terminal del paso 3 (transacción `read only`, no escribe):

```bash
python3 scripts/medir_consultas_lentas.py --encuesta 46 --explain | tee medicion-despues.txt
```

En el plan, `Function Scan on f_atributo_persona` tiene que decir `loops=1`.
Sale con 0 si la consulta y la composición están dentro del objetivo.

**De punta a punta, en la aplicación.** En la encuesta 46, «Revisar consulta»
→ ejecutar → **Composición** → cambiar el cruce → **Agregar audiencia** (en
una encuesta de prueba, no en la 46). Después, las líneas del log:

```bash
gcloud logging read \
  'resource.labels.service_name="api" AND textPayload:"[tiempos]"' \
  --project="$PROYECTO" --freshness=30m --limit=20 --format='value(textPayload)'
```

Cada línea dice el pedido, `ms_total` y cada etapa. Objetivos: `consulta`
< 2.000 ms, `composicion` < 3.000 ms (con `"origen": "guardado"` en la etapa
`segmento`), `audiencia` < 5.000 ms para 1.000 personas. **Pegar en el PR** la
salida del script y las tres líneas.

## Paso 10 · Comprobaciones en la aplicación

Recargar con caché limpia.

- [ ] **R-LEN.2.** Una consulta demográfica con tres o cuatro atributos
      responde en un par de segundos.
- [ ] **R-LEN.6.** **Composición**: mientras carga se ve «Calculando la composición… N s».
- [ ] **R-LEN.4.** Cambiar el cruce varias veces seguidas: en la pestaña Red
      del navegador queda **un** pedido a `/consultas/composicion` (los
      anteriores, «cancelado»).
- [ ] **R-LEN.3.** Esperar más de 2 horas (o bajar
      `CONSULTA_SEGMENTO_VIGENCIA_MIN` en un entorno de prueba) y pedir la
      composición: responde con el aviso de que el segmento se recalculó.
- [ ] **R-LEN.5.** **Agregar audiencia** de una consulta recién ejecutada a
      una encuesta de prueba: la cantidad agregada es la que se vio.

## Si hay que volver atrás

El código anterior no lee nada de la `0043`: se redespliega la versión
anterior y la migración queda (la tabla no molesta y la estimación de
`f_atributo_persona` solo mejora los planes). Para deshacer también la
estimación:

```bash
psql "$DSN_BOVEDA" -c "alter function f_atributo_persona(timestamptz) rows 1000"
```
