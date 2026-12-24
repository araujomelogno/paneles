# Despliegue — mapear una demográfica de un Excel o CSV, y cambiar rápido de página

**Pedido:** `specs/PEDIDO_mapeo_demografico_en_excel.md` · **Decisiones:** D107 y
D108 (cambiar de página mientras la anterior todavía carga). Van en el mismo
despliegue: están en el mismo PR y las dos son solo pantalla.
**Proyecto:** `gestion-paneles`

**Qué cambia:** solo la pantalla. Ni bóveda, ni semántico, ni secretos, ni
`functions/.env`, ni funciones. **Costo:** US$ 0.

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

Recargar la aplicación sin caché.

**El mapeo (D107).** En **Encuestas → una encuesta → + Ingestar
respuestas**, con un `.xlsx` que tenga una columna `GENERO`:

- [ ] Al marcarla «Demográfica · Sexo» aparece la tabla con cada valor, su
      cantidad de filas y la sugerencia (Femenino → F, Masculino → M).
- [ ] Con códigos (`1`, `2`), escribir `1=Femenino; 2=Masculino` en las
      opciones actualiza la tabla y completa la sugerencia.
- [ ] Una columna vacía marcada como «Sexo» muestra «No hay valores para
      mapear: cargá las opciones».
- [ ] Cerrar el modal **sin confirmar**: la carga provisoria se borra sola.

**El cambio de página (D108).** Con las herramientas del navegador abiertas, en
**Red**, elegir una conexión lenta («3G»), para que las páginas tarden:

- [ ] Entrar a **Paneles** y, antes de que cargue, a **Cumplimiento**: queda
      Cumplimiento, y no aparece nada de Paneles ni «Cannot set properties of
      null».
- [ ] Cambiar el estado de una encuesta de prueba y pasar enseguida a
      **Consultas**: se queda en Consultas. Al volver a la encuesta, el estado
      está guardado. Dejarlo como estaba.
- [ ] Sin la conexión lenta, cambiar el estado y quedarse en la ficha: se
      actualiza sola, como siempre.

## Volver atrás

En la consola de Firebase, **Hosting → historial de versiones → Revertir**. No
hay datos que deshacer. Vuelven atrás las dos cosas juntas.

## Lo que ya se cargó

Las cargas de Excel anteriores no cambian. Un valor que no llegó a una
categoría quedó guardado crudo, y **Configuración → Atributos demográficos →
Recalcular** lo resuelve si coincide con la clave o la etiqueta de una
categoría. Los códigos (`1`, `2`) no se resuelven así: hay que decir qué
significan, en `POST /atributos/<id>/recalcular` con `mapeo`, o volver a subir
el archivo como otra carga de la misma encuesta con el mapeo hecho.
