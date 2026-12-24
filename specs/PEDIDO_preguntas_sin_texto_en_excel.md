# PEDIDO — Las preguntas sin texto se descartan en silencio al ingestar un Excel

**Sistema:** Gestión de paneles · carga de respuestas (`.xlsx`, `.csv`)
**Severidad:** Media — la carga se frena con un mensaje que no dice qué falta, o
peor, sigue adelante descartando columnas sin avisar
**Detectado:** 2026-12-24
**Entrega:** una sola versión

---

## 1. Qué pasa

Al ingestar un Excel aparece solo: *«Cada pregunta necesita su código y su
texto: el texto es lo que se embebe.»*, sin decir qué filas fallan.

## 2. La causa (verificada en `web/public/js/paginas/encuestas.js`, main `693a855`)

- Con un `.sav`, el texto de cada pregunta sale de la etiqueta de la variable.
  Con un `.xlsx` o `.csv` no hay etiquetas: las filas se crean con el código (el
  encabezado de la columna) y el **texto vacío**.
- `correr()` arma las preguntas así:

  ```js
  const preguntas = $$('.pregunta-fila', preguntas$)
    .map((fila, i) => preguntaDeFila(fila, i + 1))
    .filter((p) => p.codigo && p.texto);
  ```

  Las filas sin texto **se descartan sin aviso**. Si quedan cero, aparece el
  mensaje genérico. Si queda al menos una, la ingesta sigue y **las demás
  columnas no se cargan**, sin que nadie se entere.
- Las filas demográficas no necesitan texto (van por `marcadoDemografico()`, y
  su campo de texto está deshabilitado), pero cuentan igual en ese filtro.

## 3. Qué se pide

- [ ] El aviso **nombra las filas** sin texto («Falta el texto en: EDAD, P3,
      P7») y las marca en la lista.
- [ ] Una fila sin texto que no sea demográfica ni excluida **frena** la ingesta,
      aunque haya otras completas. Nunca se descarta en silencio.
- [ ] Las filas marcadas como demográficas o como «no guardar» no se exigen ni se
      cuentan en esa validación.
- [ ] Con un `.xlsx` o `.csv`, si la fila de encabezados trae textos largos (más
      de 3 palabras), se **proponen como texto** de la pregunta y el código se
      arma corto (`P1`, `P2`…), editable. Si los encabezados son códigos, el
      texto queda vacío y se pide.

## 4. Definition of Done

- [ ] Un Excel con dos columnas sin texto muestra el aviso con sus nombres y no
      ingesta (test).
- [ ] Un Excel con solo columnas demográficas y la de identidad ingesta sin pedir
      textos (test).
- [ ] Un Excel con encabezados largos propone esos textos (test).

## 5. Costos

**US$ 0.** Solo la pantalla: `firebase deploy --only hosting`, con el proyecto de
gcloud verificado al empezar (configuración `paneles`).
