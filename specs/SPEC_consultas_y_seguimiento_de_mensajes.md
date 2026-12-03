# SPEC — Consultas más expresivas y seguimiento de los mensajes

**Sistema:** Gestión de paneles · Equipos Consultores
**Origen:** sesión de brainstorming, 2026-12-03
**Estado:** Para desarrollo · **una sola entrega**
**Se apoya en:** consultas y selección aleatoria (R-ALE), audiencias (R-AU),
composición (R-COMP), mensajes y envíos (R-CF), bandeja de WhatsApp (R-WA)

---

## Contexto verificado en el código (main `769eb7b`)

- Cada paso de la audiencia (`encuesta_audiencia_agregado`) **ya guarda la
  definición** de la consulta; la pantalla muestra solo el modo y la semilla.
- Los criterios demográficos **ya admiten** «es alguno de» (`in` / `not_in`), pero
  la pantalla pide los valores **escritos y separados por coma**.
  `tramo_etario`, `sexo` y `localidad` son categóricos; `edad` es numérica.
- Composición tiene los ámbitos todos, panel, carga y encuesta; **no** el del
  resultado de una consulta.
- **Error:** el filtro «lo recibió / no lo recibió» de la convocatoria **no
  funciona**. La pantalla manda `recibio=si` o `recibio=no` como texto, y
  `encuestas` hace `negado = "" if recibio else "not "`: la cadena `"no"` es
  verdadera, así que **las dos opciones devuelven lo mismo**.
- `envio` guarda `trabajo_id`: cada lanzamiento de un mensaje se puede
  reconstruir. `envio.id_persona` es **obligatorio**: un envío a un número que no
  es panelista no cabe en esa tabla.

---

## Problem Statement

El equipo de campo arma audiencias, envía mensajes y sigue el campo desde la
encuesta, pero le faltan herramientas para **entender lo que hizo** y **corregir
sobre la marcha**: no puede ver con qué criterios se armó cada tanda de la
audiencia, tiene que escribir a mano listas de valores separados por coma, no ve
si la muestra que sorteó se parece al segmento, no puede filtrar la convocatoria
por lo que pasó con cada mensaje —y el filtro que existe no funciona—, no ve a
quién le llegó cada envío ni por qué falló, y no puede mandarle un mensaje a una
sola persona ni probar una plantilla antes de un envío grande.

## Goals

1. **Trazabilidad de la audiencia**: saber con qué criterios entró cada tanda, y
   poder retomar esa consulta.
2. **Consultas sin escribir códigos**: elegir varias categorías con casillas.
3. **Validar la muestra antes de convocar**: comparar su composición con la del
   segmento.
4. **Seguir el campo desde dos ángulos**: por persona (¿qué le pasó a cada
   integrante?) y por envío (¿a quién le llegó este lanzamiento?).
5. **Envíos puntuales seguros**: a una persona de la convocatoria o a un número de
   prueba, sin repetir mensajes por error.

## Non-Goals

- **Rangos de edad libres combinados** («18 a 29 o 50 a 64»). La selección múltiple
  se hace sobre el **tramo etario**, que ya es categórico.
- **Editar una consulta desde el paso de la audiencia.** «Revisar consulta» la
  abre en Consultas; los cambios son una consulta nueva.
- **Reintentos automáticos** de los envíos fallidos.
- **Un tablero de entregabilidad** entre encuestas. Todo es por encuesta.

## User Stories

**Coordinador de campo**
- Como coordinador, quiero ver los criterios de cada tanda de la audiencia y
  abrirla en Consultas, para entender cómo quedó armada y sumar otra parecida.
- Como coordinador, quiero elegir varios departamentos o tramos etarios con
  casillas, para no escribir valores separados por coma.
- Como coordinador, quiero filtrar la convocatoria por el estado de un mensaje
  —no enviado, enviado, entregado, leído, con error—, para saber a quién
  recordarle o a quién llamar.
- Como coordinador, quiero ver cada lanzamiento de un mensaje con sus
  destinatarios, su celular y si llegó o falló —y por qué—, para decidir qué hacer
  con los fallidos.
- Como coordinador, quiero mandarle un mensaje a una persona puntual de la
  convocatoria, para reenviárselo cuando lo pide o cambió de número.
- Como coordinador, quiero mandar un mensaje a un número de prueba, para ver cómo
  llega antes de un envío grande.

**Analista**
- Como analista, quiero ver la composición del resultado de una consulta, y la de
  la muestra sorteada al lado de la del segmento, para saber si la muestra es
  representativa antes de convocar.

---

## Requirements — P0

### R-CON.1 — «Revisar consulta» en los pasos de la audiencia

- Dada la sección «Cómo se armó la audiencia», entonces cada paso se puede
  **desplegar** y muestra sus **criterios en lenguaje legible** —«Departamento es
  alguno de: Montevideo, Canelones · Tramo etario es 18-29»—, además del modo, la
  semilla, cuántas pidió y cuántas entraron.
- Dado un paso, entonces tiene un botón **«Revisar consulta»** que abre la sección
  Consultas con **esa definición cargada**, lista para ejecutar.
- [ ] Si algún criterio hace referencia a algo que ya no existe (una temática
      borrada, un cliente renombrado), se muestra como estaba guardado y se
      marca, sin fallar.

### R-CON.2 — Selección múltiple en los criterios demográficos

- Dado un criterio sobre una dimensión **categórica** —sexo, departamento,
  **tramo etario** y cualquier atributo categórico—, entonces los valores se eligen
  con **casillas** con las categorías reales de esa dimensión, no escribiendo.
- Dada una sola casilla marcada, entonces el criterio es «es»; con varias, «es
  alguno de». Con la opción **«excepto»**, «no es ninguno de».
- [ ] La edad numérica mantiene su forma actual (rango).
- [ ] Las consultas guardadas con el formato viejo (texto separado por coma) se
      siguen leyendo.

### R-CON.3 — Composición del resultado de una consulta

- Dado el resultado de una consulta, entonces hay una pestaña o panel
  **«Composición»**, con el **mismo componente** de la sección Composición —las
  dimensiones, los cruces y la elección entre cantidad y porcentajes (R-COMP.1)—.
- Dada una consulta **sin criterios semánticos**, entonces se ven **lado a lado**:
  - la composición del **segmento completo**;
  - la de la **muestra mostrada** (la sorteada con la semilla vigente);
  - y la **diferencia** por categoría, marcando las que se apartan más de un
    umbral configurable.
- Dada una consulta **semántica**, entonces se ve la composición de las personas
  del resultado.
- [ ] Al volver a sortear, la composición de la muestra se recalcula.
- [ ] Resuelto en la bóveda, sin tocar el store semántico ni llamar a Claude.

### R-SEG.1 — La convocatoria se filtra por el estado del mensaje

- [ ] **Corregir el error**: interpretar `recibio` como sí o no explícitos, no por
      la verdad de la cadena.
- Dado un mensaje elegido en el filtro, entonces se puede filtrar por su
  **estado**, con selección múltiple:

| Estado | Quiénes |
|---|---|
| **No enviado** | Sin ningún envío de ese mensaje |
| **Enviado** | Aceptado por Meta, sin confirmación de entrega todavía |
| **Entregado** | |
| **Leído** | |
| **Con error** | Su último envío falló |

- Dada una persona con más de un envío del mismo mensaje, entonces cuenta su
  **último** envío.
- [ ] La fila de cada persona muestra el estado del mensaje elegido y, si falló,
      el motivo.

### R-SEG.2 — Vista por envío

Distinta de R-SEG.1: aquella mira **a una persona**; esta, **un lanzamiento**.

- Dada la sección Mensajes, entonces cada mensaje lista sus **lanzamientos**
  (por `trabajo_id`): fecha, quién lo lanzó, público elegido, destinatarios y
  contadores por estado.
- Dado un lanzamiento, entonces se abre la lista de sus **destinatarios**:
  nombre, **celular**, estado, fecha del último cambio y, si falló, el **motivo**.
- Dados los fallidos, entonces se agrupan **por motivo**, traduciendo los códigos
  de Meta a texto («el número no tiene WhatsApp», «límite de mensajes de marketing
  para ese usuario», «número inválido», etc.).
- [ ] Filtros por estado y búsqueda por nombre o celular; exportar a CSV
      (auditado).
- [ ] El celular completo lo ven los roles que ya ven los datos de contacto en la
      ficha; el resto, enmascarado.

### R-SEG.3 — Enviar a una persona de la convocatoria

- Dada una fila de la convocatoria, entonces hay una acción **«Enviar mensaje»**
  que deja elegir uno de los mensajes de la encuesta.
- Dado el envío, entonces aplica **las mismas reglas** que uno masivo: encuesta en
  campo, lista negra, consentimiento de contacto, canal aceptado, celular válido,
  y el control de URL y encabezado de la plantilla (R-CTL).
- Dada una persona que **ya recibió** ese mensaje, entonces se **avisa** con la
  fecha y su estado, y se pide confirmación explícita.
- [ ] Queda en `envio` como cualquier otro, con su propio lanzamiento
      (`trabajo_id`) marcado como individual.

### R-SEG.4 — Enviar a un número de prueba

- Dado un mensaje, entonces hay una acción **«Enviar prueba»** que pide un
  **número** (y opcionalmente un nombre para los parámetros de texto).
- Dado el envío de prueba, entonces:
  - **no** crea persona, participación ni convocatoria;
  - el parámetro del botón lleva un valor de prueba fijo (por ejemplo `prueba`),
    **nunca** el `id_persona` de un panelista;
  - **no** cuenta en los contadores ni en los públicos del mensaje.
- [ ] Se registra en una tabla propia (`envio_prueba`): mensaje, número, quién,
      cuándo, estado y error. `envio` no sirve porque exige `id_persona`.
- [ ] El webhook actualiza también el estado de los envíos de prueba.
- [ ] Tope de pruebas por mensaje y por día (por ejemplo, 10), para que no se use
      como envío masivo encubierto.

> **Por qué separar la prueba.** Si un número de prueba entrara como persona,
> después aparecería en composiciones, consultas y fatiga. Y si el botón llevara un
> `id_persona` real, una respuesta de prueba se ingestaría como si fuera de ese
> panelista.

---

## Requirements — P1

- **Contadores clickeables**: en la sección Mensajes, «lo recibieron», «fallidos»,
  etc. llevan a la convocatoria con ese mensaje y ese estado ya filtrados.
- **Señalar los números sin WhatsApp**: cuando Meta informa que un número no tiene
  WhatsApp, se marca en la ficha de la persona, y la vista previa de los envíos
  siguientes lo muestra como motivo de exclusión, para no volver a gastar un
  mensaje en él.

## Requirements — P2

- Rangos de edad libres combinados.
- Reintentar desde la vista por envío solo a los fallidos de un motivo dado.

---

## Success Metrics

- **0** casos en que el filtro de la convocatoria devuelve lo mismo para opciones
  opuestas (test).
- Ningún criterio demográfico categórico escrito a mano en las consultas nuevas.
- A los dos meses: proporción de audiencias cuya muestra se revisó en Composición
  antes de convocar.
- Fallidos reenviados a números sin WhatsApp: tendiendo a **0** con la marca P1.

## Open Questions

| Pregunta | Quién | ¿Bloquea? |
|---|---|---|
| ¿Qué umbral de diferencia entre muestra y segmento se marca (5 puntos, 10)? | Investigación | No: configurable |
| ¿Qué roles ven el celular completo en la vista por envío? | Protección de datos | No: por defecto, los que ya ven contacto en la ficha |
| ¿Tope diario de envíos de prueba? | Operaciones | No: configurable |

## Entrega

**Una sola versión.** Orden: el error del filtro (R-SEG.1) primero, porque hoy da
información equivocada; después R-CON.2, R-CON.1, R-CON.3, R-SEG.2, R-SEG.3 y
R-SEG.4.

**Dependencias:** sigue las reglas del `CLAUDE.md` del repositorio —proyecto de
gcloud fijado al empezar, migración (`envio_prueba`) aplicada y
`verificar_esquema.py` en verde **antes** del `firebase deploy`, token de
COLOQUIO regenerado antes de la batería—. `VPC_CONNECTOR` se exporta **en la
terminal del despliegue** (hay varios proyectos), y después del deploy se
verifica que **todas** las funciones tengan el conector.

## Costos

| Concepto | Costo |
|---|---|
| Interfaz, consultas, composición, vistas de seguimiento | **US$ 0** |
| Envío individual | Lo que cueste cada mensaje: del orden de **US$ 0,07** en marketing para Uruguay (confirmar con la tarifa vigente de Meta) |
| Envíos de prueba | Igual que un envío individual; con el tope de 10 por mensaje y día, **menos de US$ 1 diario** en el peor caso |
| Marca de números sin WhatsApp (P1) | **Ahorra**: cada número marcado es un mensaje fallido que no se vuelve a pagar |
