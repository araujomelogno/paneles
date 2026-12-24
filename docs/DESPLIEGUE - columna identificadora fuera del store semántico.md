# Despliegue — la columna identificadora, fuera del store semántico

**Decisión:** D110 · **Proyecto:** `gestion-paneles` ·
**Región:** `southamerica-east1`

**Qué cambia:** las funciones (`api` y `procesaringesta`). Si la D109 todavía no
se desplegó, también el hosting. Sin migración, sin secretos, sin
`functions/.env`. **Costo:** US$ 0.

**Por qué importa el orden.** Primero se despliega y después se limpia. Al
revés, una carga nueva —o una detenida que se reanude— volvería a escribir lo
que se acaba de borrar.

## 1. El proyecto y el conector, antes que nada

```bash
gcloud config configurations activate paneles
```

```bash
gcloud config get-value project
```

Tiene que decir `gestion-paneles`. Si no, no se sigue.

```bash
export VPC_CONNECTOR="paneles-conn"
```

Sin esa variable **en esta terminal**, las funciones se despliegan sin conector
y no llegan a las bases.

## 2. Desplegar

Desde `main` actualizado, en la raíz del repositorio:

```bash
firebase deploy --only functions,hosting --project=gestion-paneles
```

## 3. Las cuatro funciones, con el conector

```bash
for f in api procesaringesta procesarconsulta whatsappwebhook; do
  printf '%-18s ' "$f"
  gcloud functions describe "$f" --region=southamerica-east1 \
    --project=gestion-paneles --format='value(serviceConfig.vpcConnector)'
done
```

Las cuatro tienen que nombrar `paneles-conn`. Si alguna sale vacía, exportar
`VPC_CONNECTOR` y repetir el paso 2.

## 4. Buscar lo que ya se cargó

El script no escribe —las dos conexiones son de solo lectura— y no muestra
ningún valor: solo nombres de columnas, de encuestas y cantidades.

```bash
cloud-sql-proxy gestion-paneles:southamerica-east1:paneles-boveda --port 5432 &
```

```bash
cloud-sql-proxy gestion-paneles:southamerica-east1:paneles-semantica --port 5433 &
```

```bash
export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"
export DSN_SEMANTICA="$(scripts/dsn_local.sh semantica)"
```

```bash
python3 scripts/revisar_columna_identificadora.py
```

| Sale con | Qué significa | Qué sigue |
|---|---|---|
| `0` | No queda nada | Se terminó |
| `1` | Lista encuestas y columnas con respuestas | Paso 5 |
| `2` | No se pudo comprobar | Revisar los proxies y los DSN. **No** es «está limpio» |

## 5. Limpiar cada una

Por cada encuesta que nombró el script, en la aplicación, con un rol que pueda
ingestar:

1. **Encuestas** → la encuesta → tarjeta «Cargas» → **Corregir y reprocesar**.
2. En la variable que nombró el script (por ejemplo `CEL`), marcar **Excluir la
   variable**. Si nombró dos columnas de la misma encuesta, marcar las dos.
3. **Revisar los cambios.** «Se borran del store semántico» tiene que coincidir
   con las respuestas que contó el script, y «se re-embeben» tiene que ser 0.
   Los ejemplos muestran valores reales: no compartir esa pantalla.
4. **Confirmar y reprocesar.** Corre en diferido y se sigue desde el
   seguimiento de siempre.

Eso borra las respuestas de esa columna, su historial por carga y sus vectores.
No toca a las personas, su participación ni las demás respuestas.

Si el botón está deshabilitado, hay una ingesta en curso en ese estudio: esperar
a que termine.

## 6. Comprobar

Correr otra vez el script del paso 4. Tiene que decir **«No queda nada que
limpiar»** y salir con `0`. Las encuestas ya limpias siguen listadas aparte,
«con el problema en el plan y nada escrito hoy»: es el registro de qué pasó.

En la aplicación, para ver el arreglo:

- [ ] Ingestar un archivo de prueba eligiendo el celular como identificador. En
      la revisión, esa columna figura en **Excluidas**, con el motivo «es la
      columna que identifica al respondente».
- [ ] Cerrar el modal **sin confirmar**: la carga provisoria se borra sola.

## Lo que el borrado no alcanza

Si el script encontró algo, esto le corresponde evaluarlo a quien responde por
los datos personales:

- **El proveedor de embeddings.** El texto de esas respuestas se le mandó a
  Voyage al ingestar.
- **Claude y el reranker**, solo si alguna consulta semántica recuperó una de
  esas respuestas como evidencia.
- **Los respaldos** de la instancia semántica tomados mientras el dato estuvo:
  lo conservan hasta que vencen.
- **Los veredictos de consultas completas** (`veredicto_unidad`) pueden citar el
  texto en su razón. Vencen a los 30 días.

## Volver atrás

Volver a desplegar la versión anterior. No hay datos que deshacer, pero con el
código anterior la ruta vuelve a aceptar la columna.
