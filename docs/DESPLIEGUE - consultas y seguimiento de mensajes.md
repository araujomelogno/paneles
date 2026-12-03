# Despliegue — consultas más expresivas y seguimiento de los mensajes

**Spec:** `specs/SPEC_consultas_y_seguimiento_de_mensajes.md` (R-CON.1 a
R-CON.3, R-SEG.1 a R-SEG.4 y P1) · **Decisiones:** D102 a D105
**Proyecto:** `gestion-paneles` · **Región:** `southamerica-east1`
**Precondición:** la bóveda al día hasta la **`0041`**, con el código de D101
desplegado.

**Qué cambia:**

| | Bóveda | Semántico | Secret Manager | `functions/.env` | Código |
|---|---|---|---|---|---|
| | **`0042`** (no cambia datos) | nada | nada | `MENSAJE_PRUEBAS_POR_DIA` (opcional, 10) · `COMPOSICION_UMBRAL_DIFERENCIA_PP` (opcional, 5) | backend y frontend |

La `boveda/0042` agrega:

- **`envio.error_codigo`** y un índice por `trabajo_id`: el código de Meta de un
  envío fallido, para agruparlos por motivo (R-SEG.2).
- **`envio_prueba`**: los envíos a un número de prueba (R-SEG.4). No es una
  persona y no entra en `envio`.
- **`celular_sin_whatsapp`**: los números que Meta informó sin WhatsApp (P1).
- **`envio_exportacion`**: cada CSV de los destinatarios de un lanzamiento.

**El comportamiento nuevo:**

- La convocatoria se filtra por el **estado del último envío** de un mensaje,
  con casillas (no enviado, enviado, entregado, leído, con error), y cada fila
  dice su estado y el motivo si falló. «Lo recibió» y «no lo recibió» ya no
  pueden dar lo mismo.
- Cada mensaje tiene **Envíos** (sus lanzamientos y destinatarios, con CSV
  auditado) y **Enviar prueba**; cada fila de la convocatoria, **Enviar
  mensaje**.
- Un fallido con 131026 marca el número y la persona queda afuera de los
  envíos por WhatsApp siguientes mientras tenga ese número.
- En Consultas: casillas para los atributos con categorías, «Composición» en el
  resultado y «Revisar consulta» desde los pasos de la audiencia.

**Qué NO cambia:** ningún secreto, rol, `grant`, cola ni tope de conexiones; la
superficie de COLOQUIO. La batería tiene que seguir en **24 de 24**.

**Costo.** La interfaz, la composición y las vistas: US$ 0. Cada envío
individual o de prueba es un mensaje de Meta (del orden de US$ 0,07 en
marketing para Uruguay); con el tope de 10 pruebas por mensaje y día, menos de
US$ 1 diario en el peor caso.

### Orden en una línea

proyecto fijado → **`VPC_CONNECTOR` exportado en esta terminal** → respaldo de
la bóveda → `boveda/0042` → `verificar_esquema.py` → token de COLOQUIO y
batería → `firebase deploy` → **todas las funciones con el conector** →
comprobaciones.

### Puntos de control

| # | Qué tiene que cumplirse | Paso | Si no se cumple |
|---|---|---|---|
| 1 | `VPC_CONNECTOR` exportado en **esta** terminal | 1 | No se despliega |
| 2 | Respaldo de la bóveda `SUCCESSFUL` | 2 | No se empieza |
| 3 | `verificar_esquema.py` sin faltantes | 4 | No se despliega |
| 4 | Batería de COLOQUIO en 24 de 24 | 5 | No se despliega |
| 5 | Las **cuatro** funciones con el conector | 7 | Se redespliega con `VPC_CONNECTOR` exportado |

---

## Paso 1 · Preparar la terminal — punto de control 1

```bash
setopt INTERACTIVE_COMMENTS        # macOS con zsh
export PROYECTO="gestion-paneles"
export REGION="southamerica-east1"
gcloud config set project "$PROYECTO"
gcloud config get-value project
git checkout main && git pull
ls db/boveda/0042_seguimiento_de_mensajes.sql
export VPC_CONNECTOR="paneles-conn"
echo "$VPC_CONNECTOR"
```

`gcloud config get-value project` tiene que decir **`gestion-paneles`**.
`VPC_CONNECTOR` se exporta **acá**, no en el `.zshrc`: hay varios proyectos.

## Paso 2 · Respaldo de la bóveda — punto de control 2

```bash
gcloud sql backups create --instance=paneles-boveda --project="$PROYECTO" \
  --description="antes de consultas y seguimiento de mensajes (boveda/0042)"
gcloud sql backups list --instance=paneles-boveda --project="$PROYECTO" --limit=1
```

`SUCCESSFUL`.

## Paso 3 · Aplicar `boveda/0042`

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-boveda --port 5432 &
export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"
psql "$DSN_BOVEDA" -v ON_ERROR_STOP=1 -f db/boveda/0042_seguimiento_de_mensajes.sql
```

Una transacción; termina en `COMMIT`. Re-ejecutable. No cambia datos: los
envíos que ya fallaron quedan con `error_codigo` vacío y se agrupan por su
texto («otro»).

## Paso 4 · Verificar el esquema — punto de control 3

```bash
cloud-sql-proxy gestion-paneles:$REGION:paneles-semantica --port 5433 &
export DSN_SEMANTICA="$(scripts/dsn_local.sh semantica)"
python3 scripts/verificar_esquema.py --pii
```

Sin la `0042` nombra `envio.error_codigo`, `envio_prueba`,
`celular_sin_whatsapp` y `envio_exportacion`. Con ella, **nada**.

## Paso 5 · Token de COLOQUIO y su batería — punto de control 4

```bash
source scripts/token_coloquio.sh
python3 scripts/verificar_coloquio.py
```

**24 de 24**. Las tablas nuevas no tienen `grant` para `coloquio_app`.

## Paso 6 · Desplegar

Opcional, en `functions/.env` (no son secretos; sin ellas valen 10 y 5):

```
MENSAJE_PRUEBAS_POR_DIA=10
COMPOSICION_UMBRAL_DIFERENCIA_PP=5
```

En la **misma terminal** del paso 1:

```bash
firebase deploy --only functions,hosting --project="$PROYECTO"
```

## Paso 7 · Todas las funciones con el conector — punto de control 5

```bash
for f in api procesaringesta procesarconsulta whatsappwebhook; do
  printf '%-18s ' "$f"
  gcloud functions describe "$f" --region="$REGION" --project="$PROYECTO" \
    --format='value(serviceConfig.vpcConnector)'
done
```

Las **cuatro** tienen que nombrar
`projects/gestion-paneles/locations/southamerica-east1/connectors/paneles-conn`.
Si alguna sale vacía, exportar `VPC_CONNECTOR` y volver al paso 6.

## Paso 8 · Comprobaciones en la aplicación

Recargar con caché limpia.

- [ ] **R-SEG.1.** En una encuesta con mensajes enviados, elegir el mensaje en
      el filtro de la convocatoria. Con «Enviado, Entregado, Leído» y después
      solo «No enviado» y «Con error», las dos listas no comparten a nadie y
      suman la convocatoria. Las filas con error dicen el motivo.
- [ ] **P1.** El contador «Fallidos» de un mensaje lleva a la convocatoria con
      «Con error» marcado.
- [ ] **R-SEG.2.** **Envíos** de un mensaje: cada lanzamiento con fecha,
      quién y público; sus destinatarios con estado y motivo. Exportar el CSV
      y comprobar la fila:
      ```bash
      psql "$DSN_BOVEDA" -c "select creado_en, actor_email, filas, celular_completo
                               from envio_exportacion order by id desc limit 1"
      ```
- [ ] **R-SEG.4.** **Enviar prueba** a un teléfono del equipo: llega, el
      botón abre la encuesta con `prueba` al final, y los contadores del
      mensaje no cambian. «Quedan N de 10 pruebas hoy».
- [ ] **R-SEG.3.** **Enviar mensaje** en la fila de alguien que ya lo
      recibió: la previa dice cuándo, y enviar pide la casilla. Queda en
      **Envíos** como «individual».
- [ ] **R-CON.2.** Consultas → criterio demográfico → Departamento: casillas
      con los departamentos; dos marcadas es «es alguno de»; con «Excepto»,
      «no es ninguno de».
- [ ] **R-CON.3.** Una consulta demográfica → **Composición**: segmento,
      muestra y diferencia; «Volver a sortear» la recalcula.
- [ ] **R-CON.1.** En una encuesta con audiencia armada desde consultas, la
      flecha de cada paso muestra los criterios en palabras y **Revisar
      consulta** abre Consultas con esa definición.

## Si hay que volver atrás

El código anterior no lee nada de la `0042`: se redespliega la versión
anterior y la migración queda (sus tablas no molestan). Los envíos de prueba y
las marcas de números sin WhatsApp quedan guardados para cuando se vuelva a
desplegar.
