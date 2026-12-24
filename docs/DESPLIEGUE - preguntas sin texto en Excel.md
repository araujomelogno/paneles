# Despliegue — las preguntas sin texto de un Excel o CSV

**Pedido:** `specs/PEDIDO_preguntas_sin_texto_en_excel.md` · **Decisión:** D109
**Proyecto:** `gestion-paneles`

**Qué cambia:** solo la pantalla. Ni bóveda, ni semántico, ni secretos, ni
`functions/.env`, ni funciones. **Costo:** US$ 0.

> Si se despliega junto con la D110, seguir «DESPLIEGUE - columna
> identificadora fuera del store semántico», que incluye este hosting, y volver
> acá solo para las comprobaciones del punto 3.

## 1. El proyecto, antes que nada

```bash
gcloud config configurations activate paneles
```

```bash
gcloud config get-value project
```

Tiene que decir `gestion-paneles`. Si no, no se sigue.

## 2. Desplegar

Desde `main` actualizado, en la raíz del repositorio:

```bash
firebase deploy --only hosting --project=gestion-paneles
```

## 3. Comprobar

Recargar la aplicación sin caché. En **Encuestas → una encuesta → + Ingestar
respuestas**, con un `.xlsx` que tenga una columna de identidad, dos con
encabezado corto (`EDAD`, `P7`) y una con la pregunta entera como encabezado:

- [ ] La pregunta entera aparece como **texto**, con código `P1` (o el que
      sigue, si la encuesta ya tiene cargas).
- [ ] **Ingestar** no sigue: dice «Falta el texto en: EDAD, P7» y marca esas dos
      filas en rojo.
- [ ] Con `EDAD` en «Demográfica · no guardar» y un texto en `P7`, pasa a la
      revisión.
- [ ] Cerrar el modal **sin confirmar**: la carga provisoria se borra sola.

## Qué avisar a quien carga

Dejar columnas sin texto servía, de hecho, para elegir pocas de un archivo
grande. Ahora hay que decirlo: «no guardar», o la × de la fila.

## Volver atrás

En la consola de Firebase, **Hosting → historial de versiones → Revertir**. No
hay datos que deshacer.

## Lo que ya se cargó

No cambia. Las preguntas que una carga anterior descartó por no tener texto no
están en ningún lado: se recuperan subiendo el archivo como otra carga de la
misma encuesta, con todos los textos completos.
