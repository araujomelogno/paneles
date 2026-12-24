# Despliegue — mapear una demográfica de un Excel o CSV

**Pedido:** `specs/PEDIDO_mapeo_demografico_en_excel.md` · **Decisión:** D107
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

Recargar la aplicación sin caché. En **Encuestas → una encuesta → + Ingestar
respuestas**, con un `.xlsx` que tenga una columna `GENERO`:

- [ ] Al marcarla «Demográfica · Sexo» aparece la tabla con cada valor, su
      cantidad de filas y la sugerencia (Femenino → F, Masculino → M).
- [ ] Con códigos (`1`, `2`), escribir `1=Femenino; 2=Masculino` en las
      opciones actualiza la tabla y completa la sugerencia.
- [ ] Una columna vacía marcada como «Sexo» muestra «No hay valores para
      mapear: cargá las opciones».
- [ ] Cerrar el modal **sin confirmar**: la carga provisoria se borra sola.

## Volver atrás

En la consola de Firebase, **Hosting → historial de versiones → Revertir**. No
hay datos que deshacer.

## Lo que ya se cargó

Las cargas de Excel anteriores no cambian. Un valor que no llegó a una
categoría quedó guardado crudo, y **Configuración → Atributos demográficos →
Recalcular** lo resuelve si coincide con la clave o la etiqueta de una
categoría. Los códigos (`1`, `2`) no se resuelven así: hay que decir qué
significan, en `POST /atributos/<id>/recalcular` con `mapeo`, o volver a subir
el archivo como otra carga de la misma encuesta con el mapeo hecho.
