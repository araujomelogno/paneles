# PEDIDO — Al cargar un Excel o CSV no se pueden mapear las categorías de una variable demográfica

**Sistema:** Gestión de paneles · carga de respuestas y de panelistas
**Severidad:** Alta — una variable demográfica de un Excel (por ejemplo, género →
sexo) no se puede mapear, y sus valores no llegan al atributo
**Detectado:** 2026-12-23, ingestando un `.xlsx` con la columna `GENERO` marcada
como «Demográfica · Sexo»
**Entrega:** una sola versión

---

## 1. Qué pasa

Al marcar una columna de un Excel como demográfica categórica, **no aparece la
tabla para mapear sus valores** a las categorías del atributo. Con un `.sav` sí
aparece.

## 2. La causa (verificada en `web/public/js/paginas/encuestas.js`, main `ab6fe5b`)

1. Al leer un `.xlsx` o `.csv`, las filas de preguntas se crean **sin valores**:

   ```js
   .forEach((h) => agregarFila(h, '', undefined, null, '', null,
     { muestra: calidad.muestraDeFilas(datosArchivo.filas, h) }));
   ```

   El sexto argumento (`valores`) va en `null`; solo se pasa una muestra para la
   vista previa. Con un `.sav`, el análisis del servidor sí manda los valores con
   sus conteos.

2. `refrescarMapeo` obtiene los valores con `valoresDeLaFila`, que usa
   `data-valores` y, si está vacío, los códigos del campo de opciones
   («1=Femenino; 2=Masculino»). Con un Excel ambos están vacíos, y la función
   **termina sin pintar nada**:

   ```js
   const valores = valoresDeLaFila(fila);
   if (!valores.length) return;
   ```

3. Además, escribir en el campo de opciones **no vuelve a pedir el mapeo**:
   `p-opciones.oninput` llama a `ajustarFila` y `pedirPrevia`, pero no a
   `refrescarMapeo`. Solo se recalcula al cambiar el atributo.

## 3. Qué se pide

- [ ] Al leer un `.xlsx` o `.csv`, calcular para cada columna sus **valores
      distintos con su cantidad de filas** —el mismo formato `{valor, filas}` que
      manda el análisis de un `.sav`— y pasarlos como `valores` a `agregarFila`.
      Con un tope razonable (por ejemplo, 200 valores distintos); una columna con
      más se trata como abierta.
- [ ] `refrescarMapeo` también se dispara al editar el campo de opciones.
- [ ] Si una variable demográfica categórica queda sin valores para mapear,
      mostrar un aviso en la fila («no hay valores para mapear: cargá las
      opciones»), nunca quedar en silencio.
- [ ] La sugerencia automática de mapeo (`/atributos/<clave>/sugerir-mapeo`)
      recibe los valores del Excel igual que los de un `.sav`.

## 4. Definition of Done

- [ ] Un `.xlsx` con `GENERO` = «Femenino» / «Masculino», marcado como
      «Demográfica · Sexo», muestra la tabla de mapeo con la sugerencia F / M y
      sus conteos (test).
- [ ] Lo mismo con un `.csv` y con códigos numéricos (test).
- [ ] Editar el campo de opciones actualiza la tabla de mapeo (test).
- [ ] Una demográfica categórica sin valores muestra el aviso (test).

## 5. Costos

**US$ 0.** Es lógica de la pantalla; los valores se cuentan en el navegador, que
ya tiene el archivo leído.

## 6. Despliegue

Solo cambia la pantalla: `firebase deploy --only hosting`. Sigue las reglas del
`CLAUDE.md` del repositorio: proyecto de gcloud verificado al empezar (la
configuración `paneles` de gcloud).
