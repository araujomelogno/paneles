/* Consultas semánticas (R2.4, R2.5, R2.7 a R2.11 + P1).

   La pantalla se organiza alrededor de la idea de que una consulta es una
   lista de criterios de dos tipos. Los semánticos se escriben en lenguaje
   natural; los demográficos se eligen de una lista. Eso no es un detalle de
   interfaz: es la distinción que decide dónde se resuelve cada cosa.

   Lo que la pantalla tiene que dejar ver, además del ranking:

   * la evidencia de cada persona, con estudio y pregunta (sin eso el
     resultado no se puede verificar);
   * a quién se excluyó y por qué (el que dice lo contrario es información,
     no basura);
   * qué etapas corrieron y cuáles degradaron (un ranking sin reranking es
     utilizable, pero hay que saberlo);
   * que el resultado son tokens opacos, y que ver los nombres es otro paso.
*/

import * as api from '../api.js';
import * as catalogo from '../catalogo.js';
import * as respuestas from '../respuestas.js';
import { pintarOrigen } from '../origen.js';
import * as listaNegra from '../lista_negra.js';
import {
  configurarCruces, pintarCruce, opcionesDeCruce, engancharVistasDeCruce,
} from './composicion.js';
import {
  buscadorDePagina, esc, encabezado, token, vacio, cargando, toast, modal, cerrarModal,
  leerFormulario, alerta, activarTokens, fechaCorta, confirmar,
} from '../ui.js';

// D108 — busca en lo suyo si ya se cambió de página.
const pantalla = buscadorDePagina();
const { $, $$ } = pantalla;

let contexto = {};

/* La consulta que se está armando. Vive en el módulo para que cambiar de
   pestaña y volver no la pierda. */
let definicion = {
  criterios: [],
  modo: 'estricto',
  /* R-CS · cambio 2 — cuánto se verifica, aparte del modo. */
  alcance: 'exploratorio',
  panel_id: null,
  top_n: 200,
  top_k: 25,
  /* A6 — «Personas a mostrar». Antes no se mandaba y siempre era 50. */
  limite: 50,
  umbral_distancia: 0.55,
  estrategia_puente: null,
  /* A5 — null = lo que diga el entorno (por defecto `query`). */
  tipo_embedding_criterio: null,
  /* R-ALE (D89) — cómo se eligen las personas de una consulta semántica:
     las que mejor cumplen (`ranking`) o un sorteo entre las que cumplen
     (`aleatorio`). Una consulta sin criterios semánticos es siempre un
     sorteo. La semilla no vive acá: es de cada resultado. */
  seleccion: 'ranking',
};

/* R-AU.2 (D90) — si se llegó desde una encuesta para agregarle audiencia:
   `{ id, nombre }`. El aviso queda visible y el botón del resultado es
   «Agregar a la encuesta X». */
let agregandoA = null;

/* R-ALE.1 — el orden de la tabla es solo de lectura: ordenar por nombre o por
   otra columna no cambia quiénes son. `null` = el orden de la selección. */
let ordenDeLectura = null;

/* R-CS · cambio 5 — la ejecución completa que se está mirando, si hay. */
let ejecucionAbierta = null;
let sondeo = null;
const TAM_LOTE_VERIFICACION = 25;

let ultimoResultado = null;
// R-CON.3 — el panel de composición del resultado: abierto o no, el cruce
// elegido, el umbral y la última salida (para no volver a pedirla si el
// resultado no cambió, por ejemplo al ordenar la tabla).
const composicionDelResultado = { abierta: false, cruce: '', umbral: null, clave: null,
                                  salida: null };
// D106 · R-LEN.4 — un solo pedido de composición a la vez. Cada cambio
// (cruce, umbral, otra página, otro sorteo) cancela el anterior y espera
// `ESPERA_COMPOSICION_MS` sin cambios antes de pedir: cuatro cambios seguidos
// son un pedido, no cuatro que saturan la base.
const ESPERA_COMPOSICION_MS = 400;
let composicionEnCurso = null;   // { turno, controlador, espera, reloj }
let turnoDeComposicion = 0;
let nombresResueltos = {};   // id_persona → datos de contacto, si se pidieron

/* R3.14 — las dimensiones ya no son una lista escrita acá: salen del
   catálogo de atributos, que administra un admin desde Configuración. Un
   segmentador nuevo aparece en este desplegable sin tocar una línea. */
let catalogoDeAtributos = [];

/* R7.4 — qué columnas demográficas se muestran en el ranking.

   `columnasElegidas` se recuerda por usuario en su ficha, así que
   sobrevive a recargar y a cambiar de consulta. `valoresDeColumnas` es el
   caché de esta tanda de resultados: agregar una columna **no re-ejecuta
   la consulta**, resuelve los atributos sobre los `id_persona` que ya
   están en pantalla, y de a todos en una sola llamada. De a uno, una lista
   de 200 dispara 200 consultas, y con la bóveda en un tier chico eso se
   nota. */
let columnasOfrecidas = [];
let columnasElegidas = [];
let valoresDeColumnas = {};

const OPERADORES = {
  eq: 'es', ne: 'no es', in: 'es alguno de', not_in: 'no es ninguno de',
  contiene: 'contiene', lt: 'menor que', lte: 'menor o igual que',
  gt: 'mayor que', gte: 'mayor o igual que',
};

const VEREDICTOS = {
  cumple: { etiqueta: 'Cumple', clase: 'est-vigente' },
  no_cumple: { etiqueta: 'No cumple', clase: 'est-retirado' },
  dudoso: { etiqueta: 'Dudoso', clase: 'est-pendiente' },
  sin_evidencia: { etiqueta: 'Sin evidencia', clase: 'est-inactivo' },
  /* No es un juicio: el verificador no llegó a leer la evidencia (un lote
     truncado, la API caída, el tiempo agotado). No excluye ni aprueba. */
  sin_verificar: { etiqueta: 'Sin verificar', clase: 'est-inactivo' },
  /* R-CS · cambio 4 — se leyó y no habla del criterio: ni afirma ni
     contradice. Cuenta como ausencia de evidencia. */
  irrelevante: { etiqueta: 'Irrelevante', clase: 'est-inactivo' },
  sin_evidencia_pertinente: { etiqueta: 'Sin evidencia pertinente', clase: 'est-inactivo' },
};

/* R-CS — el estado de una persona en el resultado. Si el backend no lo
   manda (una versión vieja), se muestra «sin dato»: la ausencia del campo no
   es «confirmada» (A4). */
const ESTADOS = {
  confirmada: { etiqueta: 'Confirmada', clase: 'est-vigente',
    ayuda: 'Todos los criterios semánticos tienen evidencia que los cumple.' },
  posible: { etiqueta: 'Posible', clase: 'est-pendiente',
    ayuda: 'Entró por la tolerancia del modo laxo: duda o falta de evidencia en algún criterio.' },
  pendiente: { etiqueta: 'Pendiente', clase: 'est-inactivo',
    ayuda: 'Alguna de sus evidencias quedó sin verificar: no la des por validada.' },
};

/* Por qué una evidencia quedó sin verificar, en palabras. */
const FALLOS = {
  truncamiento: 'la respuesta del verificador se cortó',
  herramienta_ausente: 'el verificador no devolvió veredictos',
  respuesta_invalida: 'la respuesta del verificador no se pudo leer',
  error_http: 'la API del verificador devolvió un error',
  error_red: 'no se pudo llegar a la API del verificador',
  omitido: 'el verificador no se pronunció',
  presupuesto_agotado: 'se terminó el tiempo de verificación',
  sin_proveedor: 'no hay verificador configurado',
};

const ETAPAS = {
  segmento_boveda: 'Segmento en la bóveda',
  ids_del_segmento: 'Ids del segmento',
  embedding: 'Embedding del criterio',
  recall: 'Recuperación (ANN)',
  gate_consentimiento: 'Gate de consentimiento',
  reranking: 'Reranking',
  unidades: 'Unidades de evidencia',
  colapso: 'Colapso a individuo',
  verificacion: 'Verificación',
  combinacion: 'Combinación de criterios',
  consulta_demografica: 'Consulta demográfica',
};

/* ── Render ─────────────────────────────────────────────────────── */

export async function render(main, ctx) {
  pantalla.usar(main);
  contexto = ctx;
  if (ctx.contexto?.agregarA) {
    // R-AU.2 — viene de «Agregar audiencia desde una consulta»: el criterio
    // que deja afuera a quien ya está en la audiencia va puesto de antemano.
    agregandoA = ctx.contexto.agregarA;
    ultimoResultado = null;
    definicion.criterios = definicion.criterios.filter(
      (c) => !(c.dimension === 'encuesta' && c.valor === agregandoA.id));
    definicion.criterios.unshift({
      tipo: 'demografico', dimension: 'encuesta', valor: agregandoA.id, operador: 'not_in',
      relacion: 'audiencia',
      etiqueta: `No está en la audiencia de «${agregandoA.nombre}»` });
  }
  // R-CON.1 — viene de «Revisar consulta» en un paso de la audiencia: se
  // carga la definición con que se armó (criterios, panel, modo, semilla),
  // para leerla o volver a correrla. No se agrega a ninguna encuesta.
  const revisando = ctx.contexto?.revisar || null;
  if (revisando?.definicion) {
    definicion = { ...definicion, ...revisando.definicion,
                   criterios: [...(revisando.definicion.criterios || [])] };
    ultimoResultado = null;
    agregandoA = null;
  }
  const [{ items: paneles }, guardadas, atributosDelCatalogo] = await Promise.all([
    api.paneles.listar(),
    api.consultas.guardadas().catch(() => ({ items: [] })),
    catalogo.cargar(),
  ]);
  catalogoDeAtributos = atributosDelCatalogo;
  // R7.4 — qué columnas se pueden elegir y cuáles tenía elegidas este
  // usuario la última vez. No bloquea la pantalla: si falla, la lista se
  // muestra como siempre.
  await cargarColumnas();

  main.innerHTML = encabezado('Consulta', 'semántica',
    'Quiénes se aproximan a un criterio, con la respuesta que lo justifica.') + `
    ${agregandoA ? `<div class="alert alert-info" id="aviso-agregando">
      <strong>Agregando audiencia a la encuesta «${esc(agregandoA.nombre)}».</strong>
      La consulta deja afuera a quienes ya están en su audiencia. Con el resultado, el
      botón es «Agregar a la encuesta».
      <button class="btn btn-outline btn-sm" id="dejar-de-agregar" style="margin-left:.5rem">
        Dejar de agregar</button></div>` : ''}
    ${revisando ? `<div class="alert alert-info" id="aviso-revisando">
      <strong>Consulta con la que se armó un paso de la audiencia de «${esc(revisando.encuesta
        || '')}»</strong>${revisando.fecha ? ` (${esc(revisando.fecha)})` : ''}. Con la misma
      semilla, correrla de nuevo devuelve la misma selección si el panel no cambió.
      ${revisando.vigente === false ? `<div data-revisar-no-vigente>Algo de lo que nombra ya no
        existe: los criterios marcados se muestran como se guardaron.</div>` : ''}</div>` : ''}
    <div class="card">
      <div class="card-header">
        <span class="card-header-title">Criterios</span>
        <span class="small muted">Los demográficos filtran; los semánticos ordenan.</span>
      </div>
      <div class="card-body">
        <div id="criterios"></div>
        <div class="toolbar" style="margin-top:.75rem">
          <button class="btn btn-outline btn-sm" id="agregar-semantico">+ Criterio semántico</button>
          <button class="btn btn-outline btn-sm" id="agregar-demografico">+ Criterio demográfico</button>
          <button class="btn btn-outline btn-sm" id="agregar-tematica"
                  title="Panelistas con información sobre un tema">+ Temática</button>
          <button class="btn btn-outline btn-sm" id="agregar-cliente"
                  title="Quienes participaron (o no) en estudios para un cliente">+ Cliente</button>
          <button class="btn btn-outline btn-sm" id="agregar-encuesta"
                  title="Quienes están (o no) en la audiencia de una encuesta, o la respondieron">+ Encuesta</button>
          <button class="btn btn-outline btn-sm" id="agregar-participacion"
                  title="Convocados o que respondieron (o no) en una ventana de tiempo">+ Participación</button>
          <span class="toolbar-spacer"></span>
          <button class="btn btn-outline btn-sm" id="parametros">Parámetros</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-body">
        <div class="form-row">
          <div class="form-group">
            <label>Panel</label>
            <select class="fselect" id="panel">
              <option value="">Todos los paneles</option>
              ${paneles.map((p) => `<option value="${p.id}">${esc(p.nombre)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>Modo</label>
            <select class="fselect" id="modo">
              <option value="estricto">Estricto — deja afuera a quien no cumple</option>
              <option value="laxo">Laxo — incluye penalizado a quien no tiene evidencia</option>
            </select>
            <div class="field-hint">
              En los dos modos, quien dice lo contrario del criterio queda afuera.
            </div>
          </div>
          <div class="form-group">
            <label>Selección</label>
            <select class="fselect" id="seleccion">
              <option value="ranking">Por ranking — los que mejor cumplen</option>
              <option value="aleatorio">Aleatorio entre los que cumplen</option>
            </select>
            <div class="field-hint" id="ayuda-seleccion"></div>
          </div>
          <div class="form-group">
            <label>Alcance</label>
            <select class="fselect" id="alcance">
              <option value="exploratorio">Exploratorio — verifica las mejores (en el momento)</option>
              <option value="completo">Completo — verifica todo lo elegible (con presupuesto)</option>
            </select>
            <div class="field-hint" id="ayuda-alcance"></div>
          </div>
        </div>
        <div class="toolbar">
          <button class="btn btn-orange" id="correr">Consultar</button>
          <button class="btn btn-outline" id="guardar">Guardar consulta</button>
          ${guardadas.items?.length ? `<select class="fselect" id="cargar-guardada" style="max-width:260px">
            <option value="">Cargar una guardada…</option>
            ${guardadas.items.map((g) => `<option value="${g.id}">${esc(g.nombre)}</option>`).join('')}
          </select>` : ''}
        </div>
      </div>
    </div>

    <div id="ejecuciones"></div>
    <div id="resultado"></div>`;

  $('#panel').value = definicion.panel_id || '';
  $('#modo').value = definicion.modo;
  $('#alcance').value = definicion.alcance;
  $('#panel').onchange = (e) => { definicion.panel_id = e.target.value ? Number(e.target.value) : null; };
  $('#modo').onchange = (e) => { definicion.modo = e.target.value; };
  $('#seleccion').value = definicion.seleccion || 'ranking';
  $('#seleccion').onchange = (e) => { definicion.seleccion = e.target.value; ayudaSeleccion(); };
  ayudaSeleccion();
  $('#agregar-encuesta').onclick = () => abrirCriterioEncuesta();
  $('#agregar-participacion').onclick = () => abrirCriterioParticipacion();
  $('#dejar-de-agregar')?.addEventListener('click', () => {
    agregandoA = null;
    contexto.irA('consultas');
  });
  $('#alcance').onchange = (e) => { definicion.alcance = e.target.value; ayudaAlcance(); };
  ayudaAlcance();
  $('#agregar-semantico').onclick = () => abrirCriterioSemantico();
  $('#agregar-demografico').onclick = () => abrirCriterioDemografico();
  $('#agregar-tematica').onclick = () => abrirCriterioTematica();
  $('#agregar-cliente').onclick = () => abrirCriterioCliente();
  $('#parametros').onclick = abrirParametros;
  $('#correr').onclick = () => correr();
  $('#guardar').onclick = abrirGuardar;
  if ($('#cargar-guardada')) $('#cargar-guardada').onchange = cargarGuardada;

  pintarCriterios();
  pintarEjecuciones();
  if (ultimoResultado) pintarResultado(ultimoResultado);
  else if (ejecucionAbierta) seguirEjecucion(ejecucionAbierta);
}

/* R-ALE — qué implica cada modo de selección. Sin criterios semánticos no
   hay elección: es un sorteo del segmento. */
function ayudaSeleccion() {
  const caja = $('#ayuda-seleccion');
  if (!caja) return;
  const semantica = definicion.criterios.some((c) => c.tipo === 'semantico');
  caja.innerHTML = !semantica
    ? 'Sin criterios semánticos las personas son siempre un <strong>sorteo</strong> del '
      + 'segmento, con semilla: nunca las primeras por nombre.'
    : definicion.seleccion === 'aleatorio'
      ? 'Se sortea entre quienes superan el umbral de confianza, se verifican en ese orden '
        + 'y quien no cumple se reemplaza por el siguiente. Con un umbral muy laxo hay más '
        + 'reemplazos (más llamadas a Claude).'
      : 'Los que mejor cumplen el criterio, en orden de relevancia.';
}

/* R-CS · cambio 2 — qué implica cada alcance, en la pantalla. */
function ayudaAlcance() {
  const caja = $('#ayuda-alcance');
  const boton = $('#correr');
  if (!caja) return;
  if (definicion.alcance === 'completo') {
    caja.innerHTML = 'Verifica <strong>todas</strong> las respuestas elegibles, en '
      + 'segundo plano. Antes de lanzarla se muestra el costo estimado y se fija un '
      + 'presupuesto que la frena sola.';
    if (boton) boton.textContent = 'Estimar costo…';
  } else {
    caja.innerHTML = `Verifica las ${definicion.top_k} personas mejor rankeadas. Rápido y `
      + 'barato; no garantiza encontrar a todas.';
    if (boton) boton.textContent = 'Consultar';
  }
}

function pintarCriterios() {
  const caja = $('#criterios');
  if (!caja) return;
  if (!definicion.criterios.length) {
    caja.innerHTML = vacio(
      'Sin criterios todavía. Escribí una frase («gente a la que le gusta el fernet») '
      + 'o agregá un filtro demográfico.', '🔎');
    return;
  }
  caja.innerHTML = definicion.criterios.map((c, i) => {
    const cuerpo = c.tipo === 'semantico'
      ? `<span class="badge badge-on">semántico</span> <strong>${esc(c.texto)}</strong>
         ${c.duro ? '<span class="badge">duro</span>' : ''}
         <span class="small muted">peso ${c.peso ?? 1}</span>`
      : c.dimension === 'cliente'
        ? `<span class="badge badge-user">cliente</span>
           <strong>${esc(c.etiqueta || `${c.operador === 'not_in' ? 'No participó' : 'Participó'}
             en estudios para ${(Array.isArray(c.valor) ? c.valor : [c.valor]).join(' o ')}`)}</strong>`
      : c.dimension === 'participacion'
        ? `<span class="badge badge-user">participación</span> <strong>${esc(c.etiqueta
          || 'Historia de participación')}</strong>`
      : c.dimension === 'encuesta'
        ? `<span class="badge badge-user">encuesta</span> <strong>${esc(c.etiqueta
          || `${c.operador === 'not_in' ? 'No ' : ''}${c.relacion === 'respondio'
            ? 'respondió' : 'está en la audiencia de'} la encuesta ${c.valor}`)}</strong>`
      : c.dimension === 'tematica'
        ? `<span class="badge badge-user">temática</span>
           ${c.etiqueta ? `<strong>${esc(c.etiqueta)}</strong>` : `Con información sobre
           <strong>${esc(Array.isArray(c.valor) ? c.valor.join(' o ') : c.valor)}</strong>`}`
      : `<span class="badge badge-user">demográfico</span>
         <strong>${esc(catalogo.etiquetaDe(catalogoDeAtributos, c.dimension))}</strong>
         ${esc(OPERADORES[c.operador] || c.operador)}${['in', 'not_in'].includes(c.operador) ? ':' : ''}
         <strong>${esc((Array.isArray(c.valor) ? c.valor : [c.valor])
           .map((v) => catalogo.etiquetaDeValor(catalogoDeAtributos, c.dimension, v)).join(', '))}</strong>`;
    return `<div class="fila-criterio">
      <div>${cuerpo}</div>
      <button class="btn btn-outline btn-sm btn-del" data-quitar="${i}">Quitar</button>
    </div>`;
  }).join('');
  $$('[data-quitar]', caja).forEach((b) => {
    b.onclick = () => { definicion.criterios.splice(Number(b.dataset.quitar), 1); pintarCriterios(); };
  });
  ayudaSeleccion();
}

/* ── Alta de criterios ──────────────────────────────────────────── */

function abrirCriterioSemantico() {
  modal({
    titulo: 'Criterio semántico',
    cuerpo: `
      <div class="form-group">
        <label>Escribilo como se lo contarías a alguien</label>
        <textarea class="finput" name="texto" rows="3"
          placeholder="gente a la que le gusta el fernet"></textarea>
        <div class="field-hint">
          Se vectoriza con el mismo modelo que la ingesta y se compara contra
          las respuestas de las encuestas.
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Peso</label>
          <input type="number" name="peso" value="1" min="0.1" step="0.1" />
          <div class="field-hint">Cuánto pesa en el puntaje combinado.</div>
        </div>
        <div class="form-group">
          <label>&nbsp;</label>
          <label style="font-weight:500; display:flex; gap:.5rem; align-items:center">
            <input type="checkbox" name="duro" /> Duro (filtra en vez de ordenar)
          </label>
          <div class="field-hint">
            Un criterio duro deja afuera a quien no lo cumple, incluso en modo laxo.
          </div>
        </div>
      </div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (caja) => {
          const datos = leerFormulario(caja);
          if (!datos.texto) { toast('Escribí el criterio.', 'err'); return; }
          definicion.criterios.push({
            tipo: 'semantico', texto: datos.texto,
            peso: Number(datos.peso) || 1, duro: !!datos.duro,
          });
          cerrarModal();
          pintarCriterios();
        } },
    ],
  });
}

/* R-TEM.6 y R-TEM.12 — «panelistas con información sobre…»: quienes
   respondieron al menos una pregunta de esa temática en alguna carga. Se
   resuelve en la bóveda, como cualquier filtro demográfico, y se puede
   combinar con un criterio semántico.

   La lista viene agrupada por área, plegable, con cuántas **personas**
   tienen cada temática (no cuántas cargas) y sin las que no tiene nadie
   (R-TEM.14). Un área se puede elegir entera. Todo va por id: renombrar un
   área o una temática no rompe una consulta guardada. Las especiales solo
   llegan si el rol puede filtrarlas; el servidor lo vuelve a controlar.
   La taxonomía es la guardada: abrir esto no llama a Claude. */
async function abrirCriterioTematica() {
  const { areas } = await api.tematicas.filtro();
  if (!areas.length) {
    toast('Todavía nadie tiene temáticas: se calculan al cargar, a partir de lo que '
      + 'respondió cada persona.', 'err');
    return;
  }
  const marca = (x) => (x.es_especial ? ' <span class="chip-marca especial">especial</span>' : '');
  const caja = modal({
    titulo: 'Filtrar por temática',
    ancho: '640px',
    cuerpo: `
      <div class="alert alert-info">
        Deja a quienes <strong>respondieron sobre ese tema</strong> en alguna carga
        (al menos una de sus preguntas, sin contar «No sabe»). Haber estado en una
        carga que lo cubría no alcanza. Para saber qué opinan, sumá un criterio
        semántico.
      </div>
      <input type="text" class="finput" id="buscar-tematica"
             placeholder="Buscar un área o una temática…" />
      <div class="tematicas-elegir" id="arbol-tematicas">${areas.map((a) => `
        <details class="area-filtro" data-area-grupo="${a.id ?? ''}">
          <summary>
            ${a.id != null ? `<label class="check" onclick="event.stopPropagation()">
              <input type="checkbox" data-area="${a.id}" />
              <strong>${esc(a.nombre)}</strong>${marca(a)}</label>`
              : `<strong>${esc(a.nombre)}</strong>`}
            <span class="small muted">${a.personas ?? a.tematicas.reduce((n, t) => Math.max(n, t.personas), 0)} persona(s)</span>
          </summary>
          <div class="area-filtro-tematicas">${a.tematicas.map((t) => `
            <label class="check" data-texto="${esc(t.nombre)} ${esc(a.nombre)}">
              <input type="checkbox" data-tematica="${t.id}" data-nombre="${esc(t.nombre)}" />
              ${esc(t.nombre)}${marca(t)}
              <span class="small muted">(${t.personas} persona${t.personas === 1 ? '' : 's'})</span>
            </label>`).join('')}</div>
        </details>`).join('')}</div>
      <div class="field-hint">Elegir un área entera equivale a tener cualquiera de sus
        temáticas. Con varias elegidas, alcanza con tener cualquiera.</div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (c) => {
          const areasElegidas = $$('[data-area]:checked', c).map((x) => Number(x.dataset.area));
          const elegidas = $$('[data-tematica]:checked', c)
            // Si el área entera ya está elegida, sus temáticas sobran.
            .filter((x) => !areasElegidas.includes(
              Number(x.closest('[data-area-grupo]').dataset.areaGrupo)))
            .map((x) => ({ id: Number(x.dataset.tematica), nombre: x.dataset.nombre }));
          if (!elegidas.length && !areasElegidas.length) {
            toast('Elegí al menos un área o una temática.', 'err');
            return;
          }
          const nombres = [
            ...areas.filter((a) => areasElegidas.includes(a.id)).map((a) => `el área ${a.nombre}`),
            ...elegidas.map((t) => t.nombre)];
          definicion.criterios.push({
            tipo: 'demografico', dimension: 'tematica',
            operador: elegidas.length + areasElegidas.length > 1 ? 'in' : 'eq',
            valor: elegidas.map((t) => t.id),
            ...(areasElegidas.length ? { areas: areasElegidas } : {}),
            etiqueta: `Con información sobre ${nombres.join(' o ')}`,
          });
          cerrarModal();
          pintarCriterios();
        } },
    ],
  });
  // Elegir el área marca (y bloquea) sus temáticas: es lo mismo.
  $$('[data-area]', caja).forEach((x) => {
    x.onchange = () => {
      $$('[data-tematica]', x.closest('details')).forEach((t) => {
        t.checked = x.checked;
        t.disabled = x.checked;
      });
    };
  });
  // La búsqueda filtra temáticas y abre las áreas donde hay algo.
  $('#buscar-tematica', caja).oninput = (e) => {
    const q = e.target.value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    $$('[data-area-grupo]', caja).forEach((grupo) => {
      let visibles = 0;
      $$('[data-texto]', grupo).forEach((fila) => {
        const texto = fila.dataset.texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const ve = !q || texto.includes(q);
        fila.style.display = ve ? '' : 'none';
        visibles += ve ? 1 : 0;
      });
      grupo.style.display = visibles ? '' : 'none';
      grupo.open = Boolean(q) && visibles > 0;
    });
  };
}

/* R-CLI.3 — participó (o no) en estudios para un cliente. Los clientes de
   cada persona salen de sus cargas; «no participó» deja afuera a quien
   estuvo en **alguna** carga de ese cliente. */
async function abrirCriterioCliente() {
  const { items } = await api.clientes.listar();
  if (!items.length) {
    toast('Todavía ninguna carga tiene clientes: se indican al crear la carga o '
      + 'desde su detalle, en Cargas.', 'err');
    return;
  }
  modal({
    titulo: 'Filtrar por cliente',
    ancho: '560px',
    cuerpo: `
      <div class="form-group"><label>Quiénes</label>
        <select class="fselect" name="operador">
          <option value="in">Participaron en estudios para…</option>
          <option value="not_in">No participaron en estudios para…</option>
        </select>
        <div class="field-hint">Se mira de qué cargas viene cada persona. «No
          participaron» excluye a quien estuvo en alguna carga de ese cliente.</div>
      </div>
      <div class="form-group"><label>Clientes</label>
        <div class="tematicas-elegir">${items.map((c) => `
          <label class="check">
            <input type="checkbox" data-cliente="${c.id}" data-nombre="${esc(c.nombre)}" />
            ${esc(c.nombre)} <span class="small muted">(${c.cargas} carga${c.cargas === 1 ? '' : 's'})</span>
          </label>`).join('')}</div>
        <div class="field-hint">Con varios elegidos, alcanza con cualquiera.</div>
      </div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (c) => {
          const elegidos = $$('[data-cliente]:checked', c)
            .map((x) => ({ id: Number(x.dataset.cliente), nombre: x.dataset.nombre }));
          if (!elegidos.length) { toast('Elegí al menos un cliente.', 'err'); return; }
          const operador = $('[name="operador"]', c).value;
          const nombres = elegidos.map((x) => x.nombre).join(' o ');
          definicion.criterios.push({
            tipo: 'demografico', dimension: 'cliente', operador,
            valor: elegidos.map((x) => x.id),
            etiqueta: `${operador === 'not_in' ? 'No participó' : 'Participó'} en estudios para ${nombres}`,
          });
          cerrarModal();
          pintarCriterios();
        } },
    ],
  });
}

/* R-AU.1 (D90) — «está en la audiencia de la encuesta X» o «respondió la
   encuesta X», para incluir o excluir. Se resuelve en la bóveda, sobre la
   participación, y se combina con todo lo demás. */
async function abrirCriterioEncuesta() {
  const { items } = await api.encuestas.listar();
  if (!items.length) { toast('Todavía no hay encuestas.', 'err'); return; }
  modal({
    titulo: 'Filtrar por una encuesta',
    ancho: '560px',
    cuerpo: `
      <div class="form-group"><label>Encuesta</label>
        <select class="fselect" name="encuesta">${items.map((e) =>
          `<option value="${e.id}">${esc(e.nombre)}</option>`).join('')}</select></div>
      <div class="form-row">
        <div class="form-group"><label>Quiénes</label>
          <select class="fselect" name="operador">
            <option value="not_in">Excluir a quienes…</option>
            <option value="in">Solo quienes…</option>
          </select></div>
        <div class="form-group"><label>&nbsp;</label>
          <select class="fselect" name="relacion">
            <option value="audiencia">están en su audiencia</option>
            <option value="respondio">la respondieron</option>
          </select></div>
      </div>
      <div class="field-hint">Para no repetirle un estudio a quien estuvo en la ola anterior,
        o para volver a hablar solo con quienes respondieron.</div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (c) => {
          const id = Number($('[name="encuesta"]', c).value);
          const nombre = items.find((e) => e.id === id)?.nombre || `#${id}`;
          const operador = $('[name="operador"]', c).value;
          const relacion = $('[name="relacion"]', c).value;
          const que = relacion === 'respondio' ? 'respondió' : 'está en la audiencia de';
          definicion.criterios.push({
            tipo: 'demografico', dimension: 'encuesta', valor: id, operador, relacion,
            etiqueta: `${operador === 'not_in' ? 'No ' : ''}${operador === 'not_in' ? que
              : que.charAt(0).toUpperCase() + que.slice(1)} «${nombre}»`,
          });
          cerrarModal();
          pintarCriterios();
        } },
    ],
  });
}

/* R-PAR.1 (D96) — la historia de participación: convocado o respondió, sí o
   no, en una ventana (últimos N meses, entre dos fechas o alguna vez) y,
   opcionalmente, cuántas veces. Se resuelve en la bóveda; la etiqueta la
   arma el servidor al normalizar (la de acá es la misma, para mostrarla ya). */
function abrirCriterioParticipacion() {
  const caja = modal({
    titulo: 'Historia de participación',
    ancho: '600px',
    cuerpo: `
      <div class="form-row">
        <div class="form-group"><label>Quiénes</label>
          <select class="fselect" name="relacion">
            <option value="convocado">Convocados</option>
            <option value="respondio">Que respondieron</option>
          </select>
          <div class="field-hint" data-ayuda-relacion></div></div>
        <div class="form-group"><label>&nbsp;</label>
          <select class="fselect" name="operador">
            <option value="not_in">No (excluir)</option>
            <option value="in">Sí (solo esos)</option>
          </select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Cuándo</label>
          <select class="fselect" name="ventana">
            <option value="meses">En los últimos…</option>
            <option value="entre">Entre dos fechas</option>
            <option value="siempre">Alguna vez</option>
          </select></div>
        <div class="form-group" data-ventana="meses"><label>Meses</label>
          <input type="number" class="finput" name="meses" min="1" max="240" value="6" /></div>
        <div class="form-group hidden" data-ventana="entre"><label>Desde</label>
          <input type="date" name="desde" /></div>
        <div class="form-group hidden" data-ventana="entre"><label>Hasta</label>
          <input type="date" name="hasta" /></div>
      </div>
      <div class="form-group"><label>Veces (opcional)</label>
        <input type="number" class="finput" name="veces" min="1" value="1" style="max-width:8rem" />
        <div class="field-hint">Con «Sí», al menos esas veces; con «No», menos de esas veces.
          Por ejemplo: convocados <em>Sí</em>, 3 veces, y respondieron <em>No</em>, alguna vez.</div></div>
      <div class="field-hint">Para cuidar la fatiga (no convocados en los últimos 6 meses), priorizar
        a los activos (respondieron en el último año) o depurar el panel (convocados que nunca
        respondieron). Se combina con todos los demás criterios y con la selección aleatoria.</div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (c) => {
          const relacion = $('[name="relacion"]', c).value;
          const operador = $('[name="operador"]', c).value;
          const tipo = $('[name="ventana"]', c).value;
          const ventana = { tipo };
          if (tipo === 'meses') ventana.meses = Number($('[name="meses"]', c).value) || 6;
          if (tipo === 'entre') {
            ventana.desde = $('[name="desde"]', c).value;
            ventana.hasta = $('[name="hasta"]', c).value;
            if (!ventana.desde || !ventana.hasta) {
              toast('Indicá las dos fechas de la ventana.', 'err');
              return;
            }
          }
          const veces = Math.max(1, Number($('[name="veces"]', c).value) || 1);
          definicion.criterios.push({
            tipo: 'demografico', dimension: 'participacion', relacion, operador, ventana, veces,
            etiqueta: etiquetaDeParticipacion(relacion, operador, ventana, veces),
          });
          cerrarModal();
          pintarCriterios();
        } },
    ],
  });
  const ayuda = () => {
    $('[data-ayuda-relacion]', caja).textContent = $('[name="relacion"]', caja).value === 'respondio'
      ? 'Respondió una encuesta cuya fecha de campo cae en la ventana.'
      : 'Convocado en la ventana, incluso si entró por una carga sin convocatoria formal.';
  };
  $('[name="relacion"]', caja).onchange = ayuda;
  ayuda();
  $('[name="ventana"]', caja).onchange = (e) => {
    $$('[data-ventana]', caja).forEach((g) => g.classList.toggle('hidden', g.dataset.ventana !== e.target.value));
  };
}

/* La misma etiqueta que `demografia._criterio_participacion`. */
export function etiquetaDeParticipacion(relacion, operador, ventana, veces = 1) {
  const que = relacion === 'respondio' ? 'respondió' : 'convocado';
  const Que = que.charAt(0).toUpperCase() + que.slice(1);
  const cuando = ventana.tipo === 'meses' ? `en los últimos ${ventana.meses} meses`
    : ventana.tipo === 'entre' ? `entre el ${ventana.desde} y el ${ventana.hasta}` : 'alguna vez';
  if (veces > 1) {
    return operador === 'in' ? `${Que} al menos ${veces} veces ${cuando}`
      : `${Que} menos de ${veces} veces ${cuando}`;
  }
  if (operador === 'in') return `${Que} ${cuando}`;
  return ventana.tipo === 'siempre' ? `Nunca ${que}` : `No ${que} ${cuando}`;
}

/* R-CON.2 (D102) — un criterio categórico se elige con casillas de las
   categorías reales del catálogo: una marcada es «es», varias «es alguno
   de», y con «excepto» «no es ninguno de». Escribir «Montevideo,Canelones»
   a mano dejaba el filtro en cero ante cualquier diferencia con la clave
   canónica. Lo que no tiene categorías (la edad, un atributo numérico o de
   texto) sigue con operador y valor; las consultas guardadas con el formato
   anterior (una lista) se leen igual, porque el criterio es el mismo. */
function abrirCriterioDemografico() {
  const caja = modal({
    titulo: 'Criterio demográfico',
    cuerpo: `
      <div class="alert alert-info">
        Los atributos demográficos viven en la bóveda. Este filtro se resuelve
        ahí y nunca se copia al store semántico.
      </div>
      <div class="form-group"><label>Dimensión</label>
        <select class="fselect" name="dimension">
          ${catalogo.filtrables(catalogoDeAtributos).map((a) =>
            `<option value="${esc(a.clave)}">${esc(a.etiqueta)}${a.es_especial ? ' · especial' : ''}</option>`).join('')}
        </select></div>
      <div data-seccion="categorias">
        <div class="form-group"><label>Categorías</label>
          <div id="casillas-categorias" style="display:flex;flex-wrap:wrap;gap:.3rem .9rem"></div>
          <div class="toolbar" style="margin-top:.4rem">
            <button type="button" class="btn-link small" data-marcar="todas">Marcar todas</button>
            <button type="button" class="btn-link small" data-marcar="ninguna">Ninguna</button>
          </div></div>
        <label class="check small"><input type="checkbox" id="criterio-excepto" />
          Excepto: quienes <strong>no</strong> son ninguna de las marcadas</label>
        <div class="field-hint" id="resumen-categorias"></div>
      </div>
      <div data-seccion="libre">
        <div class="form-row">
          <div class="form-group"><label>Operador</label>
            <select class="fselect" name="operador">
              ${Object.entries(OPERADORES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}
            </select></div>
          <div class="form-group"><label>Valor</label>
            <input type="text" name="valor" placeholder="30" />
            <div class="field-hint" id="hint-valor">
              Para «es alguno de», separá los valores con coma.
            </div></div>
        </div>
      </div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (c) => {
          const criterio = criterioDelModal(c);
          if (!criterio) return;
          definicion.criterios.push(criterio);
          cerrarModal();
          pintarCriterios();
        } },
    ],
  });
  const dimension$ = $('[name="dimension"]', caja);
  const actualizar = () => pintarSeccionesDeCriterio(caja, dimension$.value);
  dimension$.onchange = actualizar;
  $('#criterio-excepto', caja).onchange = () => resumirCategorias(caja);
  $$('[data-marcar]', caja).forEach((b) => {
    b.onclick = () => {
      $$('[data-categoria]', caja).forEach((x) => { x.checked = b.dataset.marcar === 'todas'; });
      resumirCategorias(caja);
    };
  });
  actualizar();
}

function pintarSeccionesDeCriterio(caja, clave) {
  const categorias = catalogo.categoriasDe(catalogoDeAtributos, clave);
  const conCasillas = categorias.length > 0;
  $('[data-seccion="categorias"]', caja).hidden = !conCasillas;
  $('[data-seccion="libre"]', caja).hidden = conCasillas;
  $('#casillas-categorias', caja).innerHTML = categorias.map((cat) => `
    <label class="check small"><input type="checkbox" data-categoria value="${esc(cat.clave)}" />
      ${esc(cat.etiqueta)}</label>`).join('');
  $$('[data-categoria]', caja).forEach((x) => { x.onchange = () => resumirCategorias(caja); });
  $('#criterio-excepto', caja).checked = false;
  $('#hint-valor', caja).textContent = clave === 'edad' ? 'Un número de años.'
    : 'Para «es alguno de», separá los valores con coma.';
  resumirCategorias(caja);
}

/* Lo que va a quedar, en palabras, mientras se marca. */
function resumirCategorias(caja) {
  const marcadas = $$('[data-categoria]', caja).filter((x) => x.checked);
  const excepto = $('#criterio-excepto', caja).checked;
  const etiquetas = marcadas.map((x) => x.parentElement.textContent.trim());
  $('#resumen-categorias', caja).textContent = !marcadas.length ? 'Marcá al menos una.'
    : excepto ? `No es ninguno de: ${etiquetas.join(', ')}`
      : marcadas.length === 1 ? `Es ${etiquetas[0]}` : `Es alguno de: ${etiquetas.join(', ')}`;
}

/* El criterio que arma el modal: `eq` con una casilla, `in` con varias,
   `not_in` con «excepto». Sin categorías, operador y valor como antes. */
function criterioDelModal(caja) {
  const dimension = $('[name="dimension"]', caja).value;
  if (!$('[data-seccion="categorias"]', caja).hidden) {
    const valores = $$('[data-categoria]', caja).filter((x) => x.checked).map((x) => x.value);
    if (!valores.length) { toast('Marcá al menos una categoría.', 'err'); return null; }
    const excepto = $('#criterio-excepto', caja).checked;
    return {
      tipo: 'demografico', dimension,
      operador: excepto ? 'not_in' : valores.length === 1 ? 'eq' : 'in',
      valor: excepto || valores.length > 1 ? valores : valores[0],
    };
  }
  const operador = $('[name="operador"]', caja).value;
  const valor = $('[name="valor"]', caja).value.trim();
  if (!valor) { toast('Falta el valor.', 'err'); return null; }
  const lista = ['in', 'not_in'].includes(operador);
  return {
    tipo: 'demografico', dimension, operador,
    valor: lista ? valor.split(',').map((v) => v.trim()).filter(Boolean) : valor,
  };
}

/* A6 — los cuatro parámetros, nombrados por lo que hacen. `limite` estaba
   en la API y no en el formulario: subir `top_k` verificaba (y pagaba) más
   personas y la pantalla seguía mostrando 50, así que parecía que el
   parámetro no hacía nada. */
const llamadasPorCriterio = (topK) => Math.max(1, Math.ceil(topK / TAM_LOTE_VERIFICACION));

function abrirParametros() {
  modal({
    titulo: 'Parámetros de la consulta',
    ancho: '680px',
    cuerpo: `
      <div class="form-row">
        <div class="form-group"><label>Pool de recuperación (top_n)</label>
          <input type="number" name="top_n" value="${definicion.top_n}" min="1" max="2000" />
          <div class="field-hint">
            Cuántas <em>respuestas</em> trae el vecino más cercano antes de
            colapsar a personas. Más pool = más recall y más costo.
          </div></div>
        <div class="form-group"><label>A verificar (top_k)</label>
          <input type="number" name="top_k" value="${definicion.top_k}" min="1" max="200" />
          <div class="field-hint">
            Cuántas personas se mandan a verificar. <strong>Es la palanca
            directa sobre el gasto</strong>: la verificación es la etapa más
            cara. De 25 a 200 la multiplica por ocho; con lotes de
            ${TAM_LOTE_VERIFICACION}, pasa de una llamada a Claude a ocho
            <em>por criterio</em>.
            <div id="costo-top-k" class="small" style="margin-top:.25rem"></div>
          </div></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Personas a mostrar (limite)</label>
          <input type="number" name="limite" value="${definicion.limite}" min="1" max="200" />
          <div class="field-hint">
            Cuántas personas del ranking se muestran. En el alcance completo es
            el tamaño de página.
            <div id="aviso-limite" class="small" style="margin-top:.25rem;color:var(--warn,#b45309)"></div>
          </div></div>
        <div class="form-group"><label>Umbral de confianza (distancia)</label>
          <input type="number" name="umbral_distancia" step="0.05" min="0" max="2"
                 value="${definicion.umbral_distancia}" />
          <div class="field-hint">
            Por encima de esta distancia el resultado se marca de confianza
            baja. No excluye a nadie: lo señala.
          </div></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Estrategia de puente</label>
          <select class="fselect" name="estrategia_puente">
            <option value="">Automática (por selectividad)</option>
            <option value="demografico_primero">Demográfico primero</option>
            <option value="semantico_primero">Semántico primero</option>
          </select>
          <div class="field-hint">
            Cuál de los dos stores filtra primero. En automático lo decide el
            tamaño del segmento.
          </div></div>
        <div class="form-group"><label>Embedding del criterio</label>
          <select class="fselect" name="tipo_embedding_criterio">
            <option value="">Según la configuración (por defecto: consulta)</option>
            <option value="query">Como consulta (query)</option>
            <option value="document">Como documento (comportamiento anterior)</option>
          </select>
          <div class="field-hint">
            Cómo se vectoriza la frase del criterio. Para comparar con cómo
            daba antes; el diagnóstico dice cuál se usó.
          </div></div>
      </div>`,
    acciones: [
      { texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar', clase: 'btn-dark', onClick: (caja) => {
          const datos = leerFormulario(caja);
          const topK = Number(datos.top_k) || 25;
          const limite = Number(datos.limite) || 50;
          if (definicion.alcance !== 'completo' && limite > topK) {
            toast(`No se pueden mostrar ${limite} personas si se verifican ${topK}: `
              + 'bajá «Personas a mostrar» o subí «A verificar».', 'err');
            return;
          }
          definicion.top_n = Number(datos.top_n) || 200;
          definicion.top_k = topK;
          definicion.limite = limite;
          definicion.umbral_distancia = datos.umbral_distancia === null
            ? 0.55 : Number(datos.umbral_distancia);
          definicion.estrategia_puente = datos.estrategia_puente || null;
          definicion.tipo_embedding_criterio = datos.tipo_embedding_criterio || null;
          cerrarModal();
          ayudaAlcance();
          toast('Parámetros actualizados.', 'ok');
        } },
    ],
  });
  const caja = $('.modal-box');
  $('[name="estrategia_puente"]', caja).value = definicion.estrategia_puente || '';
  $('[name="tipo_embedding_criterio"]', caja).value = definicion.tipo_embedding_criterio || '';
  /* A6 — el aviso va en el formulario, mientras se escribe, y no al recibir
     un resultado con menos personas de las pedidas. */
  const revisar = () => {
    const topK = Number($('[name="top_k"]', caja).value) || 0;
    const limite = Number($('[name="limite"]', caja).value) || 0;
    const llamadas = llamadasPorCriterio(topK);
    $('#costo-top-k', caja).textContent = topK
      ? `≈ ${llamadas} llamada(s) a Claude por criterio (hasta ${llamadas * 3} si cada `
        + 'persona aporta tres evidencias distintas).' : '';
    $('#aviso-limite', caja).textContent = definicion.alcance !== 'completo' && limite > topK
      ? `Se verifican ${topK} personas: como mucho vas a ver ${topK}. Pedir ${limite} `
        + 'no trae más gente, la recorta igual.' : '';
  };
  ['top_k', 'limite'].forEach((n) => { $(`[name="${n}"]`, caja).oninput = revisar; });
  revisar();
}

/* ── Correr ─────────────────────────────────────────────────────── */

/* R-ALE — la definición con la que se pidió el resultado que se ve: la
   misma semilla y la misma página. Es lo que se manda para exportar o para
   ir a otra página, así lo que se baja o se agrega es lo que se ve. */
function definicionDelResultado(extra = {}) {
  const seleccion = ultimoResultado?.seleccion || {};
  return {
    ...definicion,
    ...(seleccion.semilla ? { semilla: seleccion.semilla } : {}),
    ...(ultimoResultado?.paginacion && ultimoResultado.tipo === 'demografica'
      ? { pagina: ultimoResultado.paginacion.pagina } : {}),
    ...extra,
  };
}

async function correr({ semilla = null, pagina = 1 } = {}) {
  if (!definicion.criterios.length) {
    toast('Agregá al menos un criterio.', 'err');
    return;
  }
  if (definicion.alcance === 'completo') {
    await abrirEstimacionCompleta();
    return;
  }
  const boton = $('#correr');
  boton.disabled = true;
  boton.textContent = 'Consultando…';
  $('#resultado').innerHTML = cargando();
  nombresResueltos = {};
  detenerSondeo();
  ejecucionAbierta = null;
  ordenDeLectura = null;
  try {
    // Sin semilla, el servidor sortea con una nueva: «Volver a sortear» es
    // correr sin la anterior. Con semilla, la misma selección (otra página).
    ultimoResultado = await api.consultas.correr({
      ...definicion, ...(semilla ? { semilla } : {}), ...(pagina > 1 ? { pagina } : {}) });
    // R7.4 — los atributos de las columnas elegidas se resuelven sobre el
    // conjunto recién obtenido, en una sola llamada y antes de pintar.
    await resolverColumnas(ultimoResultado);
    pintarResultado(ultimoResultado);
  } catch (error) {
    $('#resultado').innerHTML = alerta(error.message);
  } finally {
    boton.disabled = false;
    ayudaAlcance();
  }
}

/* ── R-CS · cambio 5 · La consulta completa ─────────────────────── */

const fmtUsd = (n) => (n == null ? '—' : `US$ ${Number(n).toFixed(n < 1 ? 4 : 2)}`);
const puedeLanzarCompleta = () => ['admin', 'operaciones'].includes(contexto.actor?.rol);

/* A2 — el costo **en la pantalla, antes de confirmar**. La estimación sale
   de la misma ruta que lanza, con `solo_estimar`. */
async function abrirEstimacionCompleta() {
  const caja = modal({
    titulo: 'Consulta completa — costo estimado',
    ancho: '720px',
    cuerpo: cargando('16vh'),
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
  let e;
  try {
    e = await api.consultas.estimar({ ...definicion, alcance: 'completo' });
  } catch (error) {
    $('.modal-body', caja).innerHTML = alerta(error.message);
    return;
  }
  const est = e.estimacion;
  const veces = e.exploratoria.usd ? Math.round(est.usd / e.exploratoria.usd) : null;
  $('.modal-body', caja).innerHTML = `
    <p>Se van a verificar <strong>${est.unidades.toLocaleString('es-UY')}</strong>
      unidad(es) de evidencia (textos distintos) de
      <strong>${e.personas_habilitadas.toLocaleString('es-UY')}</strong> persona(s)
      habilitadas, en ${e.lotes} lote(s) y ~${est.llamadas} llamada(s) a Claude.</p>
    <div class="table-wrap"><table>
      <thead><tr><th>Criterio</th><th>Unidades</th><th>Llamadas</th><th>Estimado</th></tr></thead>
      <tbody>${est.por_criterio.map((c) => `<tr>
        <td class="small">${esc(c.criterio)}</td><td class="mono">${c.unidades}</td>
        <td class="mono">${c.llamadas}</td><td class="mono">${fmtUsd(c.usd)}</td></tr>`).join('')}
      </tbody></table></div>
    <dl class="kv" style="margin-top:.75rem">
      <dt>Costo estimado</dt><dd><strong>${fmtUsd(est.usd)}</strong>
        <span class="small muted">(incluye ${Math.round((est.margen - 1) * 100)}% de margen
        por reintentos y subdivisiones)</span></dd>
      <dt>La exploratoria</dt><dd>${fmtUsd(e.exploratoria.usd)} como mucho${veces && veces > 1
        ? ` · la completa cuesta ~${veces} veces más` : ''}</dd>
      <dt>Supuestos</dt><dd class="small muted">${esc(est.supuestos)}</dd>
    </dl>
    ${e.excede_el_maximo ? `<div class="alert alert-error">La estimación supera el
      máximo por ejecución (${fmtUsd(e.presupuesto_maximo_usd)}). Acotá la consulta
      —panel, criterios demográficos— o usá la exploratoria.</div>` : ''}
    ${puedeLanzarCompleta() ? `
      <div class="form-row" style="margin-top:.5rem">
        <div class="form-group"><label>Presupuesto (US$)</label>
          <input type="number" name="presupuesto" step="0.01" min="0.01"
                 max="${e.presupuesto_maximo_usd}" value="${e.presupuesto_sugerido_usd}" />
          <div class="field-hint">Obligatorio. Si se alcanza, la ejecución se
            detiene sola y lo verificado se conserva. Máximo
            ${fmtUsd(e.presupuesto_maximo_usd)}.</div></div>
      </div>
      <label class="finalidad"><input type="checkbox" name="confirmo" />
        <span><span class="f-titulo">Entiendo el costo y quiero lanzarla.</span></span></label>`
    : `<div class="alert alert-info">Lanzar una consulta completa lo hace un
        responsable de operaciones o un admin: es un gasto que alguien tiene que
        aprobar. Podés pasarle esta estimación.</div>`}`;
  if (!puedeLanzarCompleta() || e.excede_el_maximo) return;
  const pie = $('.modal-foot', caja) || $('.modal-body', caja);
  const lanzar = document.createElement('button');
  lanzar.className = 'btn btn-orange';
  lanzar.textContent = 'Lanzar la consulta completa';
  lanzar.onclick = async () => {
    const presupuesto = Number($('[name="presupuesto"]', caja).value);
    if (!$('[name="confirmo"]', caja).checked) { toast('Confirmá el costo.', 'err'); return; }
    if (!(presupuesto > 0)) { toast('Fijá un presupuesto.', 'err'); return; }
    lanzar.disabled = true;
    try {
      const estado = await api.consultas.lanzarCompleta(definicion, presupuesto);
      cerrarModal();
      toast('Consulta completa encolada. Podés cerrar la pantalla: sigue sola.', 'ok');
      ultimoResultado = null;
      seguirEjecucion(estado.ejecucion_id);
      pintarEjecuciones();
    } catch (error) {
      lanzar.disabled = false;
      toast(error.message, 'err');
    }
  };
  pie.appendChild(lanzar);
}

function detenerSondeo() {
  if (sondeo) clearTimeout(sondeo);
  sondeo = null;
}

/* El avance sale de la base: sobrevive a recargar y a cambiar de pestaña. */
async function seguirEjecucion(id) {
  detenerSondeo();
  ejecucionAbierta = id;
  let estado;
  try {
    estado = await api.consultas.ejecucion(id, { solo_estado: 1 });
  } catch (error) {
    $('#resultado').innerHTML = alerta(error.message);
    return;
  }
  // Al volver a la sección se retoma: `ejecucionAbierta` queda.
  if (ejecucionAbierta !== id || !pantalla.vigente()) return;
  $('#resultado').innerHTML = progresoHtml(estado);
  engancharProgreso(estado);
  if (!estado.terminal) {
    sondeo = setTimeout(() => seguirEjecucion(id), 4000);
  } else {
    await abrirResultadoCompleto(id, 1, estado);
  }
}

function progresoHtml(e) {
  const gastado = e.presupuesto_usd
    ? Math.min(100, Math.round(100 * (e.costo_real_usd || 0) / e.presupuesto_usd)) : 0;
  return `<div class="card" id="progreso-completa"><div class="card-body">
    <div class="fila-criterio">
      <div><strong>Consulta completa</strong> <span class="small muted">${esc((e.criterios || []).join(' · '))}</span></div>
      <span class="est ${e.terminal ? (e.estado === 'terminada' ? 'est-vigente' : 'est-pendiente') : 'est-inactivo'}">${esc(e.estado_etiqueta)}</span>
    </div>
    <div class="small" style="margin:.5rem 0 .2rem">Avance: ${e.lotes_ok + e.lotes_fallidos + e.lotes_omitidos}
      de ${e.lotes_total} lote(s) · ${e.unidades_verificadas} de ${e.unidades_total} unidad(es)
      ${e.segundos_restantes != null ? ` · faltan ~${Math.ceil(e.segundos_restantes / 60)} min` : ''}</div>
    <div class="barra"><span style="width:${e.porcentaje}%"></span></div>
    <div class="small" style="margin:.5rem 0 .2rem">Gasto: ${fmtUsd(e.costo_real_usd)} de
      ${fmtUsd(e.presupuesto_usd)} (estimado ${fmtUsd(e.costo_estimado?.usd)})</div>
    <div class="barra ${gastado >= 90 ? '' : 'ok'}"><span style="width:${gastado}%"></span></div>
    ${e.problemas?.length ? `<div class="alert alert-warn" style="margin-top:.6rem">
      ${e.problemas.length} lote(s) con problemas: ${esc(e.problemas.slice(0, 3)
        .map((p) => `#${p.indice} ${p.estado}${p.error ? ` — ${p.error}` : ''}`).join(' · '))}</div>` : ''}
    <div class="toolbar" style="margin-top:.6rem">
      ${!e.terminal ? '<button class="btn btn-outline btn-sm" id="ver-parcial">Ver lo verificado hasta ahora</button>' : ''}
      ${!e.terminal && puedeLanzarCompleta() ? '<button class="btn btn-outline btn-sm" id="cancelar-completa">Cancelar</button>' : ''}
      ${e.terminal && puedeLanzarCompleta() && (e.lotes_fallidos || e.lotes_omitidos) ? `
        <button class="btn btn-outline btn-sm" id="reintentar-completa">${e.estado === 'detenida_por_presupuesto'
          ? 'Ampliar presupuesto y seguir' : 'Reintentar lotes fallidos'}</button>` : ''}
    </div>
  </div></div>`;
}

function engancharProgreso(e) {
  const parcial = $('#ver-parcial');
  if (parcial) parcial.onclick = () => abrirResultadoCompleto(e.ejecucion_id, 1, e);
  const cancelar = $('#cancelar-completa');
  if (cancelar) {
    cancelar.onclick = async () => {
      if (!window.confirm('¿Cancelar? Lo verificado se conserva; los lotes que no empezaron no se procesan.')) return;
      try { await api.consultas.cancelarEjecucion(e.ejecucion_id); seguirEjecucion(e.ejecucion_id); }
      catch (error) { toast(error.message, 'err'); }
    };
  }
  const reintentar = $('#reintentar-completa');
  if (reintentar) {
    reintentar.onclick = async () => {
      let presupuesto = null;
      if (e.estado === 'detenida_por_presupuesto') {
        const texto = window.prompt(`Nuevo presupuesto en US$ (hoy ${fmtUsd(e.presupuesto_usd)}):`);
        if (!texto) return;
        presupuesto = Number(texto.replace(',', '.'));
      }
      try {
        await api.consultas.reintentarEjecucion(e.ejecucion_id, presupuesto);
        toast('Lotes reencolados.', 'ok');
        seguirEjecucion(e.ejecucion_id);
      } catch (error) { toast(error.message, 'err'); }
    };
  }
}

async function abrirResultadoCompleto(id, pagina, estado) {
  detenerSondeo();
  ejecucionAbierta = id;
  try {
    ultimoResultado = await api.consultas.ejecucion(id, { pagina, por_pagina: definicion.limite });
    await resolverColumnas(ultimoResultado);
    pintarResultado(ultimoResultado);
    if (estado && !estado.terminal && pantalla.vigente()) {
      $('#resultado').insertAdjacentHTML('afterbegin', progresoHtml(estado));
      engancharProgreso(estado);
      sondeo = setTimeout(() => seguirEjecucion(id), 8000);
    }
  } catch (error) {
    $('#resultado').innerHTML = alerta(error.message);
  }
}

/* Las completas recientes: volver a la de ayer sin tener que guardar nada. */
async function pintarEjecuciones() {
  const caja = $('#ejecuciones');
  if (!caja) return;
  let items = [];
  try { ({ items } = await api.consultas.ejecuciones()); } catch { items = []; }
  if (!items.length) { caja.innerHTML = ''; return; }
  caja.innerHTML = `<div class="card">
    <div class="card-header"><span class="card-header-title">Consultas completas recientes</span>
      <span class="small muted">Corren en segundo plano; el resultado se arma al abrirlas, con el consentimiento de hoy.</span></div>
    <div class="card-body tight"><div class="table-wrap"><table>
      <thead><tr><th>Criterios</th><th>Estado</th><th>Avance</th><th>Gasto</th><th>Lanzada</th><th></th></tr></thead>
      <tbody>${items.slice(0, 8).map((e) => `<tr>
        <td class="small">${esc((e.criterios || []).join(' · '))}</td>
        <td><span class="est ${e.estado === 'terminada' ? 'est-vigente' : e.terminal ? 'est-pendiente' : 'est-inactivo'}">${esc(e.estado_etiqueta)}</span></td>
        <td class="mono">${e.porcentaje}%</td>
        <td class="mono small">${fmtUsd(e.costo_real_usd)} / ${fmtUsd(e.presupuesto_usd)}</td>
        <td class="small">${esc(fechaCorta(e.creado_en))}</td>
        <td><button class="btn btn-outline btn-sm" data-ejecucion="${esc(e.ejecucion_id)}">Abrir</button></td>
      </tr>`).join('')}</tbody></table></div></div></div>`;
  $$('[data-ejecucion]', caja).forEach((b) => {
    b.onclick = () => { ultimoResultado = null; seguirEjecucion(b.dataset.ejecucion); };
  });
}

/* ── Resultado ──────────────────────────────────────────────────── */

function pintarResultado(resultado) {
  const caja = $('#resultado');
  if (!caja) return;

  /* SC1 — la consulta demográfica salía acá por un `return` temprano y nunca
     llegaba a la barra de acciones: ficha, columnas, CSV, reidentificar y
     crear panel existían solo para la semántica, que es el camino menos
     transitado. Ahora los dos tipos pasan por la misma barra
     (`barraDeAcciones` + `engancharAcciones`); lo que cambia es la tabla. */
  const esDemografica = resultado.tipo === 'demografica';
  const esCompleta = resultado.alcance === 'completo';

  caja.innerHTML = `
    ${pintarSeleccion(resultado)}
    ${esDemografica ? avisoDemografica(resultado) : `
      ${pintarVerificacionIncompleta(resultado)}
      ${pintarDegradaciones(resultado)}
      ${esCompleta ? pintarResumenCompleta(resultado) : pintarPuente(resultado)}`}
    <div class="card">
      <div class="card-header">
        <span class="card-header-title">${esDemografica
          ? `${resultado.total} persona(s)${resultado.items.length < resultado.total
            ? ` <span class="small muted">· se muestran ${resultado.items.length}</span>` : ''}`
          : `Ranking — ${resultado.total} persona(s)${pintarRecorte(resultado)}`}</span>
        ${barraDeAcciones(resultado)}
      </div>
      <div class="card-body tight">
        ${esDemografica ? tablaDemografica(resultado) : tablaRanking(resultado)}
        ${esCompleta || esDemografica ? paginacionHtml(resultado) : ''}
      </div>
    </div>
    <div id="composicion-resultado"></div>
    ${esDemografica ? '' : `${pintarExcluidos(resultado)}${esCompleta ? '' : pintarDiagnostico(resultado)}`}`;

  activarTokens(caja);
  engancharAcciones(caja, resultado);
  // R-CON.3 — abierta, la composición acompaña al resultado: otro sorteo u
  // otra página la recalculan.
  if (composicionDelResultado.abierta) cargarComposicionDelResultado(resultado);
  $$('[data-pagina-resultado]', caja).forEach((b) => {
    b.onclick = () => (esCompleta
      ? abrirResultadoCompleto(resultado.ejecucion.ejecucion_id,
        Number(b.dataset.paginaResultado), resultado.ejecucion)
      // R-ALE.1 — otra página del mismo sorteo: la misma semilla, así dos
      // páginas no repiten ni pierden a nadie.
      : correr({ semilla: resultado.seleccion?.semilla,
                 pagina: Number(b.dataset.paginaResultado) }));
  });
  $('#volver-a-sortear', caja)?.addEventListener('click', () => correr());
  $$('[data-ordenar]', caja).forEach((th) => {
    th.onclick = () => {
      const clave = th.dataset.ordenar;
      ordenDeLectura = ordenDeLectura?.clave === clave && !ordenDeLectura.desc
        ? { clave, desc: true } : clave === '#' ? null : { clave, desc: false };
      pintarResultado(resultado);
    };
  });
}

/* ── R-CON.3 (D102) · La composición del resultado ───────────────── */

/* Sin criterios semánticos, el resultado es un sorteo del segmento: se
   muestran lado a lado el segmento completo, la muestra que se ve (la misma
   semilla y página) y la diferencia por categoría, marcando la que se aparta
   más que el umbral. Con criterios semánticos, la composición de las personas
   del resultado. Todo se cuenta en la bóveda: no toca el store semántico ni
   llama a Claude. Los cruces son los de la sección Composición. */
function pedidoDeComposicion(resultado) {
  const dimensiones = catalogo.categoricos(catalogoDeAtributos).map((a) => a.clave);
  const comun = { dimensiones, cruce: composicionDelResultado.cruce || undefined,
                  umbralPp: composicionDelResultado.umbral ?? undefined };
  if (resultado.tipo === 'demografica') {
    // D106 — el segmento que guardó la ejecución: la composición no lo
    // vuelve a calcular. La definición viaja igual, por si venció.
    return { ...comun, definicion: definicionDelResultado(),
             ejecucionId: resultado.diagnostico?.ejecucion_id };
  }
  return { ...comun, idsPersona: resultado.items.map((item) => item.id_persona) };
}

function cancelarComposicionEnCurso() {
  if (!composicionEnCurso) return;
  clearTimeout(composicionEnCurso.espera);
  clearInterval(composicionEnCurso.reloj);
  composicionEnCurso.controlador.abort();
  composicionEnCurso = null;
}

/* R-LEN.6 — la composición siempre termina con algo a la vista: mientras
   carga, el tiempo que lleva; si falla o se corta (la pantalla deja de
   esperar a los `api.consultas.tiempoComposicionMs`, antes que Hosting), el
   motivo y «Reintentar». Nunca en blanco ni girando para siempre. */
function cargarComposicionDelResultado(resultado, { inmediato = false } = {}) {
  const caja = $('#composicion-resultado');
  if (!caja) return;
  if (!composicionDelResultado.abierta) {
    cancelarComposicionEnCurso();
    caja.innerHTML = '';
    return;
  }
  const pedido = pedidoDeComposicion(resultado);
  const clave = JSON.stringify(pedido);
  if (composicionDelResultado.clave === clave && composicionDelResultado.salida) {
    cancelarComposicionEnCurso();
    pintarComposicionDelResultado(caja, resultado, composicionDelResultado.salida);
    return;
  }
  cancelarComposicionEnCurso();
  const turno = ++turnoDeComposicion;
  const controlador = new AbortController();
  const desde = Date.now();
  // Si ya hay una composición a la vista queda, con el indicador arriba: los
  // controles (cruce, umbral) siguen a mano y el próximo cambio cancela este.
  const indicador = `<p class="small muted" data-composicion-cargando style="margin:.4rem 0">
    Calculando la composición… <span data-composicion-transcurrido>0 s</span></p>`;
  $('[data-composicion-cargando]', caja)?.remove();
  if ($('[data-composicion-resultado]', caja)) caja.insertAdjacentHTML('afterbegin', indicador);
  else caja.innerHTML = `<div class="card"><div class="card-body">${cargando('6vh')}${indicador}</div></div>`;
  const reloj = setInterval(() => {
    const visible = $('[data-composicion-transcurrido]', caja);
    if (visible) visible.textContent = `${Math.round((Date.now() - desde) / 1000)} s`;
  }, 1000);
  const lanzar = async () => {
    try {
      const salida = await api.consultas.composicion({ ...pedido, signal: controlador.signal });
      if (turno !== turnoDeComposicion) return;
      Object.assign(composicionDelResultado, { clave, salida });
      configurarCruces(catalogoDeAtributos, salida.vistas_de_cruce);
      pintarComposicionDelResultado(caja, resultado, salida);
    } catch (error) {
      if (turno !== turnoDeComposicion || error?.name === 'AbortError') return;
      caja.innerHTML = `<div class="card" data-composicion-error><div class="card-body">
        ${alerta(error.message || 'No se pudo calcular la composición.')}
        <div class="toolbar"><button class="btn btn-outline btn-sm"
          data-composicion-reintentar>Reintentar</button></div></div></div>`;
      $('[data-composicion-reintentar]', caja).onclick = () => {
        composicionDelResultado.clave = null;
        cargarComposicionDelResultado(resultado, { inmediato: true });
      };
    } finally {
      if (turno === turnoDeComposicion) {
        clearInterval(reloj);
        composicionEnCurso = null;
      }
    }
  };
  composicionEnCurso = {
    turno, controlador, reloj,
    espera: setTimeout(lanzar, inmediato ? 0 : ESPERA_COMPOSICION_MS),
  };
}

const porcentaje = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)} %`);

function tablaComparada(d) {
  return `<div class="table-wrap"><table data-comparacion="${esc(d.dimension)}">
    <thead><tr><th>${esc(catalogo.etiquetaDe(catalogoDeAtributos, d.dimension))}</th>
      <th class="num">Segmento</th><th class="num">%</th>
      <th class="num">Muestra</th><th class="num">%</th>
      <th class="num">Diferencia</th></tr></thead>
    <tbody>${d.categorias.map((c) => `<tr ${c.se_aparta ? 'data-se-aparta class="fila-alerta"' : ''}>
      <td class="td-strong">${esc(catalogo.etiquetaDeValor(catalogoDeAtributos, d.dimension,
        c.categoria))}</td>
      <td class="num">${c.segmento}</td><td class="num">${porcentaje(c.proporcion_segmento)}</td>
      <td class="num">${c.muestra}</td><td class="num">${porcentaje(c.proporcion_muestra)}</td>
      <td class="num ${c.se_aparta ? 'texto-peligro td-strong' : ''}">${c.diferencia_pp > 0 ? '+' : ''}${
        c.diferencia_pp} pp${c.se_aparta ? ' ⚠' : ''}</td></tr>`).join('')}</tbody>
    </table></div>
    ${d.sin_dato_segmento ? `<p class="small muted">${d.sin_dato_segmento} del segmento sin
      dato.</p>` : ''}`;
}

function tablaDeComposicion(d) {
  return `<div class="table-wrap"><table data-composicion="${esc(d.dimension)}">
    <thead><tr><th>${esc(catalogo.etiquetaDe(catalogoDeAtributos, d.dimension))}</th>
      <th class="num">Personas</th><th class="num">%</th></tr></thead>
    <tbody>${d.categorias.map((c) => `<tr>
      <td class="td-strong">${esc(catalogo.etiquetaDeValor(catalogoDeAtributos, d.dimension,
        c.categoria))}</td>
      <td class="num">${c.observados}</td><td class="num">${porcentaje(c.proporcion_observada)}</td>
    </tr>`).join('')}</tbody></table></div>
    ${d.sin_dato ? `<p class="small muted">${d.sin_dato} sin dato.</p>` : ''}`;
}

function pintarComposicionDelResultado(caja, resultado, salida) {
  const comparada = !!salida.comparacion;
  const dimensionesDisponibles = catalogo.categoricos(catalogoDeAtributos);
  const [cruceA, cruceB] = (composicionDelResultado.cruce || '').split(',');
  const opcion = (a, actual) => `<option value="${esc(a.clave)}" ${a.clave === actual
    ? 'selected' : ''}>${esc(a.etiqueta)}</option>`;
  caja.innerHTML = `<div class="card" data-composicion-resultado>
    <div class="card-header">
      <span class="card-header-title">Composición del resultado</span>
      <span class="badge badge-off">en la bóveda</span>
    </div>
    <div class="card-body">
      ${comparada ? `<div class="resultado" data-resumen-composicion>
          <div class="r"><div class="r-num" data-segmento>${salida.segmento}</div>
            <div class="r-label">En el segmento</div></div>
          <div class="r"><div class="r-num" data-muestra>${salida.muestra}</div>
            <div class="r-label">En la muestra que se ve</div></div>
          <div class="r ${salida.se_apartan ? 'alerta' : ''}"><div class="r-num" data-se-apartan
            >${salida.se_apartan}</div><div class="r-label">Categorías que se apartan</div></div>
        </div>
        <div class="toolbar" style="margin:.6rem 0">
          <label class="small">Marcar las que se apartan más de
            <input type="number" id="umbral-composicion" min="0" max="100" step="0.5"
              value="${salida.umbral_pp}" style="width:5rem" /> puntos</label>
          <span class="small muted">Semilla <code>${esc(salida.ambito?.semilla || '')}</code>:
            «Volver a sortear» la recalcula.</span>
        </div>`
    : `<p class="small muted">${salida.miembros} persona(s) del resultado.</p>`}
      ${(salida.avisos || []).map((a) => `<p class="small muted">${esc(a)}</p>`).join('')}
      ${comparada ? salida.comparacion.map(tablaComparada).join('')
    : salida.dimensiones.map(tablaDeComposicion).join('')}
      <div class="toolbar" style="margin-top:.8rem">
        <span class="small">Cruzar</span>
        <select class="fselect" id="cruce-a" style="width:auto"><option value="">—</option>
          ${dimensionesDisponibles.map((a) => opcion(a, cruceA)).join('')}</select>
        <span class="small">×</span>
        <select class="fselect" id="cruce-b" style="width:auto"><option value="">—</option>
          ${dimensionesDisponibles.map((a) => opcion(a, cruceB)).join('')}</select>
        <button class="btn btn-outline btn-sm" id="cruzar-composicion">Cruzar</button>
      </div>
    </div></div>
    ${salida.cruce ? pintarCruce(salida.cruce, opcionesDeCruce(salida, 'cruce')) : ''}
    ${salida.cruce_segmento ? pintarCruce(salida.cruce_segmento,
      opcionesDeCruce(salida, 'cruce-segmento')) : ''}`;
  engancharVistasDeCruce(caja, salida);
  const umbral = $('#umbral-composicion', caja);
  if (umbral) {
    umbral.onchange = () => {
      composicionDelResultado.umbral = Number(umbral.value);
      cargarComposicionDelResultado(resultado);
    };
  }
  $('#cruzar-composicion', caja).onclick = () => {
    const a = $('#cruce-a', caja).value;
    const b = $('#cruce-b', caja).value;
    if ((a || b) && (!a || !b || a === b)) {
      toast('Elegí dos dimensiones distintas para cruzar.', 'err');
      return;
    }
    composicionDelResultado.cruce = a && b ? `${a},${b}` : '';
    cargarComposicionDelResultado(resultado);
  };
}

/* R-ALE — cómo se eligieron las personas, a la vista: el modo, la semilla
   (para rehacer y auditar) y, en el aleatorio semántico, el pool, cuántas se
   verificaron y cuántas se reemplazaron. */
function pintarSeleccion(resultado) {
  const s = resultado.seleccion;
  if (!s || s.modo !== 'aleatorio') return '';
  const semantica = s.pool != null;
  return `<div class="card" id="seleccion-aplicada"><div class="card-body">
    <div class="toolbar">
      <span><span class="badge badge-user">Selección aleatoria</span>
        <span class="small muted">semilla</span> <code data-semilla>${esc(s.semilla || '')}</code></span>
      <span class="toolbar-spacer"></span>
      ${resultado.alcance === 'completo' ? ''
        : '<button class="btn btn-outline btn-sm" id="volver-a-sortear">Volver a sortear</button>'}
    </div>
    ${semantica ? `<div class="resultado" style="margin-top:.75rem" data-informe-sorteo>
      <div class="r"><div class="r-num" data-pool>${s.pool}</div><div class="r-label">En el pool</div></div>
      <div class="r"><div class="r-num">${s.sorteadas ?? '—'}</div><div class="r-label">Sorteadas</div></div>
      <div class="r"><div class="r-num" data-verificadas>${s.verificadas ?? '—'}</div><div class="r-label">Verificadas</div></div>
      <div class="r"><div class="r-num" data-reemplazadas>${s.reemplazadas ?? '—'}</div><div class="r-label">Reemplazadas</div></div>
      <div class="r"><div class="r-num" data-quedaron>${s.quedaron ?? resultado.total}</div><div class="r-label">Quedaron</div></div>
    </div>${(s.avisos || []).map((a) => alerta(a, 'warn')).join('')}`
    : `<p class="small muted" style="margin:.5rem 0 0">Las personas son un sorteo del segmento:
        con la misma semilla, la misma selección. Ordenar la tabla no cambia quiénes son.</p>`}
  </div></div>`;
}

/* R-ALE.1 — los ítems en el orden de lectura elegido (o el de la selección).
   Es una copia: la selección no cambia. */
function enOrdenDeLectura(items) {
  if (!ordenDeLectura) return items.map((item, i) => [item, i]);
  const { clave, desc } = ordenDeLectura;
  const valor = (item) => (clave === 'nombre'
    ? (nombresResueltos[item.id_persona]?.nombre || '')
    : (item[clave] ?? valoresDeColumnas[item.id_persona]?.[clave]?.etiqueta_valor
      ?? valoresDeColumnas[item.id_persona]?.[clave]?.valor ?? ''));
  return items.map((item, i) => [item, i]).sort(([a], [b]) => {
    const comparado = String(valor(a)).localeCompare(String(valor(b)), 'es', { numeric: true });
    return desc ? -comparado : comparado;
  });
}

/* A6 — el recorte, a la vista: cuántas personas se verificaron frente a
   cuántas se muestran. Sin esto, «50 resultados» con `top_k` 150 se lee como
   «no hay más gente que cumpla». */
function pintarRecorte(resultado) {
  const r = resultado.recorte;
  if (!r) return '';
  const partes = [`se revisaron ${r.personas_verificadas}`
    + (r.personas_pertinentes != null && r.personas_pertinentes < r.personas_verificadas
      ? ` (${r.personas_pertinentes} con evidencia pertinente)` : '')];
  if (r.recortado) partes.push(`se muestran ${r.mostradas} (Personas a mostrar = ${r.limite})`);
  return ` <span class="small muted">· ${partes.join(' · ')}</span>`;
}

function paginacionHtml(resultado) {
  const p = resultado.paginacion;
  if (!p || p.paginas <= 1) return '';
  // Primera, última y las vecinas de la actual: con 137 personas y páginas
  // chicas serían treinta botones.
  const visibles = [...new Set([1, p.pagina - 1, p.pagina, p.pagina + 1, p.paginas])]
    .filter((i) => i >= 1 && i <= p.paginas).sort((x, y) => x - y);
  const botones = [];
  visibles.forEach((i, k) => {
    if (k && i - visibles[k - 1] > 1) botones.push('<span class="muted">…</span>');
    botones.push(`<button class="btn btn-sm ${i === p.pagina ? 'btn-dark' : 'btn-outline'}"
      data-pagina-resultado="${i}">${i}</button>`);
  });
  return `<div class="toolbar" style="padding:.75rem 1.5rem">
      <span class="small muted">Página ${p.pagina} de ${p.paginas} · ${p.total} persona(s)
        · ${p.por_pagina} por página</span>
      <span class="toolbar-spacer"></span>${botones.join('')}</div>`;
}

/* R-CS · cambio 5 — qué se verificó en una completa, por criterio, y cuánto
   costó. Ocupa el lugar del puente: en la completa no hay pool ni top-k. */
function pintarResumenCompleta(resultado) {
  const v = resultado.verificacion || {};
  const c = resultado.costo || {};
  return `<div class="card"><div class="card-body">
    <dl class="kv">
      <dt>Alcance</dt><dd><strong>Completo</strong> — ${esc(resultado.ejecucion?.estado_etiqueta || '')}
        <div class="small muted" style="font-weight:500">Las personas se arman al abrir el
          resultado, con el consentimiento de hoy: quien retiró el uso semántico ya no está.</div></dd>
      <dt>Verificación</dt><dd>${(v.por_criterio || []).map((x) => `<div class="small">
        <strong>${esc(x.criterio)}</strong>: ${x.verificadas} de ${x.unidades} unidad(es)
        verificadas · ${x.irrelevantes} irrelevante(s)${x.sin_verificar
          ? ` · <span style="color:var(--warn,#b45309)">${x.sin_verificar} sin verificar</span>` : ''}</div>`).join('')}</dd>
      <dt>Costo</dt><dd>${fmtUsd(c.usd)} de ${fmtUsd(c.presupuesto_usd)} presupuestados
        <span class="small muted">(estimado ${fmtUsd(c.estimado?.usd)})</span></dd>
    </dl>
  </div></div>`;
}

/* SC3 — la barra de acciones, una sola vez para los dos tipos de
   resultado. La próxima acción que se agregue se agrega acá y aparece en
   los dos: duplicarla en cada tabla es lo que dejó a la demográfica sin
   ninguna. */
function barraDeAcciones(resultado) {
  const reidentificado = hayReidentificacion(resultado);
  return `<div class="toolbar" id="acciones-resultado">
      <button class="btn btn-outline btn-sm" id="ver-nombres">Ver quiénes son</button>
      <button class="btn btn-outline btn-sm" id="bajar-csv">Descargar CSV</button>
      <button class="btn btn-outline btn-sm" id="bajar-csv-pii"
        ${reidentificado ? '' : 'disabled'}
        title="${reidentificado
          ? 'CSV con nombre, documento y contacto. Queda registrado.'
          : 'Primero hay que reidentificar: exportar con datos no puede ser un segundo camino para sacar PII.'}"
        >CSV con datos</button>
      <button class="btn btn-outline btn-sm" id="elegir-columnas">Columnas</button>
      <button class="btn btn-outline btn-sm" id="ver-composicion"
        title="Sexo, edad, departamento… del resultado, resuelto en la bóveda"
        aria-pressed="${composicionDelResultado.abierta}">Composición</button>
      <button class="btn btn-outline btn-sm" id="crear-panel">Crear panel</button>
      <button class="btn btn-outline btn-sm" id="crear-encuesta"
        title="Una encuesta independiente con estas personas como audiencia">Crear encuesta</button>
      ${agregandoA ? `<button class="btn btn-orange btn-sm" id="agregar-a-encuesta">Agregar a la
        encuesta «${esc(agregandoA.nombre)}»</button>` : ''}
    </div>`;
}

function engancharAcciones(caja, resultado) {
  $('#ver-nombres', caja).onclick = verNombres;
  $('#bajar-csv', caja).onclick = bajarCsv;
  $('#bajar-csv-pii', caja).onclick = bajarCsvIdentificado;
  $('#crear-panel', caja).onclick = crearPanelDesdeConsulta;
  $('#crear-encuesta', caja).onclick = crearEncuestaDesdeConsulta;
  $('#agregar-a-encuesta', caja)?.addEventListener('click', agregarALaEncuesta);
  $('#elegir-columnas', caja).onclick = abrirElegirColumnas;
  $('#ver-composicion', caja).onclick = () => {
    composicionDelResultado.abierta = !composicionDelResultado.abierta;
    $('#ver-composicion', caja).setAttribute('aria-pressed', String(composicionDelResultado.abierta));
    cargarComposicionDelResultado(resultado, { inmediato: true });
  };
  $$('[data-detalle]', caja).forEach((b) => {
    b.onclick = () => abrirDetalle(resultado.items[Number(b.dataset.detalle)]);
  });
  // R7.3 — la ficha se abre sin perder el resultado: es un modal encima de
  // la lista, y cerrarlo no vuelve a consultar nada.
  $$('[data-ficha]', caja).forEach((b) => {
    b.onclick = () => abrirFicha(resultado.items[Number(b.dataset.ficha)]);
  });
  const intercambio = $('#ver-intercambio', caja);
  if (intercambio) intercambio.onclick = () => verIntercambio(intercambio.dataset.ejecucion);
}

function tablaRanking(resultado) {
  return resultado.items.length ? `<div class="table-wrap"><table>
      <thead><tr>
        <th>#</th><th>Persona</th>
        ${columnasElegidas.map((c) => `<th>${esc(etiquetaDeColumna(c))}</th>`).join('')}
        <th>Puntaje</th><th>Confianza</th>
        <th>Criterios</th><th>Evidencia</th>
      </tr></thead>
      <tbody>${resultado.items.map((item, i) => filaItem(item, i)).join('')}</tbody>
    </table></div>` : vacio(
      'Nadie quedó en el ranking. Probá el modo laxo, subí el pool o '
      + 'revisá los criterios.', '🕳️');
}

/* SC2 — la lista demográfica. Las diferencias legítimas se conservan: no
   tiene puntaje, ni confianza, ni criterios, ni evidencia, y no se inventan
   columnas vacías para que se parezca al ranking. El orden es el del
   listado, no un ranking. Y es seudónima, como la semántica: el nombre
   aparece solo después de «Ver quiénes son», que queda registrado. */
const COLUMNAS_DEMOGRAFICAS_POR_DEFECTO = ['sexo', 'tramo_etario', 'localidad'];

function columnasDeLaDemografica() {
  return columnasElegidas.length ? columnasElegidas : COLUMNAS_DEMOGRAFICAS_POR_DEFECTO;
}

function tablaDemografica(resultado) {
  if (!resultado.items.length) return vacio('El segmento está vacío.', '🕳️');
  const columnas = columnasDeLaDemografica();
  const marca = (clave) => (ordenDeLectura?.clave === clave
    ? (ordenDeLectura.desc ? ' ▾' : ' ▴') : '');
  const desplazamiento = ((resultado.paginacion?.pagina || 1) - 1)
    * (resultado.paginacion?.por_pagina || 0);
  return `<div class="table-wrap"><table id="tabla-demografica">
      <thead><tr>
        <th data-ordenar="#" title="El orden del sorteo" style="cursor:pointer">#</th>
        <th data-ordenar="nombre" style="cursor:pointer"
          title="Ordenar por nombre (después de «Ver quiénes son»)">Persona${marca('nombre')}</th>
        ${columnas.map((c) => `<th data-ordenar="${esc(c)}" style="cursor:pointer">${esc(
          etiquetaDeColumna(c))}${marca(c)}</th>`).join('')}
      </tr></thead>
      <tbody>${enOrdenDeLectura(resultado.items).map(([item, i]) =>
        filaDemografica(item, i + desplazamiento, columnas)).join('')}</tbody>
    </table></div>
    ${columnasElegidas.length ? '' : `<p class="field-hint" style="padding:.5rem 1.5rem">
      Con «Columnas» elegís qué atributos ver; la elección se recuerda y no
      vuelve a correr la consulta.</p>`}`;
}

function filaDemografica(item, indice, columnas) {
  const nombre = nombresResueltos[item.id_persona]?.nombre;
  return `<tr class="${item.lista_negra ? 'en-lista-negra' : ''}" data-fila-persona="${esc(item.id_persona)}">
    <td class="mono">${indice + 1}</td>
    <td>${nombre ? `<div class="td-strong">${esc(nombre)}</div>` : ''}
        ${token(item.id_persona)} ${listaNegra.marca(item.lista_negra)}
        <button class="btn btn-outline btn-sm" data-ficha="${indice}"
                style="margin-top:.35rem">Ficha</button></td>
    ${columnas.map((c) => `<td>${celdaDemografica(item, c)}</td>`).join('')}
  </tr>`;
}

/* Las columnas por defecto vienen en el propio resultado; las elegidas, del
   mismo `/resultados/atributos` que usa el ranking. */
function celdaDemografica(item, clave) {
  if (!columnasElegidas.length) {
    return item[clave] ? esc(item[clave]) : '<span class="muted small">sin dato</span>';
  }
  return celdaDeColumna(item.id_persona, clave);
}

function avisoDemografica(resultado) {
  return `<div class="alert alert-info">
      Consulta puramente demográfica: se resolvió entera en la bóveda y no se
      abrió conexión al store semántico. No hay puntaje ni evidencia: las personas
      son un sorteo del segmento. ${resultado.items.length ? 'Ver quiénes son, exportar'
        + ' y crear un panel o una encuesta funcionan igual que con un resultado semántico.' : ''}
    </div>`;
}

/* R-CS · A4 — sin `estado` (un backend viejo) no se asume nada favorable. */
function estadoHtml(item) {
  const e = ESTADOS[item.estado];
  if (!e) return '<div class="small muted" title="El servidor no informó el estado.">estado sin dato</div>';
  return `<div style="margin-bottom:.25rem"><span class="est ${e.clase}" title="${esc(e.ayuda)}">${esc(e.etiqueta)}</span></div>`;
}

function filaItem(item, indice) {
  const nombre = nombresResueltos[item.id_persona]?.nombre;
  const mejor = item.evidencias[0];
  // R-LN.2 — marcada, no oculta; el motivo va en el `title` si llegó.
  return `<tr class="${item.lista_negra ? 'en-lista-negra' : ''}">
    <td class="mono">${indice + 1}</td>
    <td>${nombre ? `<div class="td-strong">${esc(nombre)}</div>` : ''}
        ${token(item.id_persona)} ${listaNegra.marca(item.lista_negra)}
        <button class="btn btn-outline btn-sm" data-ficha="${indice}"
                style="margin-top:.35rem">Ficha</button></td>
    ${columnasElegidas.map((c) => `<td>${celdaDeColumna(item.id_persona, c)}</td>`).join('')}
    <td><div class="barra ${item.puntaje >= 0.7 ? 'ok' : ''}">
          <span style="width:${Math.round(item.puntaje * 100)}%"></span></div>
        <div class="small mono">${item.puntaje.toFixed(3)}</div></td>
    <td>${estadoHtml(item)}
        <span class="est est-${item.confianza === 'alta' ? 'vigente' : 'pendiente'}">
          ${item.confianza === 'alta' ? 'alta' : 'baja'}</span>
        ${item.penalizado ? '<div class="small muted">penalizado</div>' : ''}
        ${item.verificacion_incompleta
          ? '<div class="small" style="color:var(--warn,#b45309)" title="Alguna de sus evidencias quedó sin verificar: no es un resultado completo.">verificación incompleta</div>'
          : ''}</td>
    <td>${item.criterios.map((c) => {
          const v = VEREDICTOS[c.veredicto] || { etiqueta: c.veredicto, clase: '' };
          return `<div class="small"><span class="est ${v.clase}">${esc(v.etiqueta)}</span>
                  ${esc(c.criterio)}</div>`;
        }).join('')}</td>
    <td>${mejor ? `<div class="small">${esc((mejor.valor_texto || '').slice(0, 90))}</div>
          <div class="small muted">${esc(mejor.estudio || '')} · ${esc(mejor.pregunta_codigo || '')}</div>`
        : '<span class="muted">—</span>'}
        <button class="btn btn-outline btn-sm" data-detalle="${indice}"
                style="margin-top:.35rem">Ver</button></td>
  </tr>`;
}

/* ── R7.4 · Las columnas de la lista ───────────────────────────── */

const etiquetaDeColumna = (clave) =>
  (columnasOfrecidas.find((c) => c.clave === clave) || {}).etiqueta
  || catalogo.etiquetaDe(catalogoDeAtributos, clave) || clave;

/* «Sin dato» y no una celda vacía ni una categoría: que a alguien le falte
   el atributo es información, y confundirlo con un valor es peor que no
   mostrarlo. El backend devuelve el atributo **ausente** del objeto —no una
   cadena vacía— justamente para que acá no se pueda confundir. */
function celdaDeColumna(idPersona, clave) {
  const valor = (valoresDeColumnas[idPersona] || {})[clave];
  const texto = valor && (valor.etiqueta_valor || valor.valor
    || (valor.valor_num != null ? String(valor.valor_num) : null));
  if (!texto) return '<span class="muted small">sin dato</span>';
  return esc(texto);
}

async function cargarColumnas() {
  try {
    const [{ items }, preferencias] = await Promise.all([
      api.atributos.columnas(),
      api.preferenciasDeUsuario.ver().catch(() => ({ columnas_resultado: [] })),
    ]);
    columnasOfrecidas = items;
    // Solo las que siguen existiendo: un atributo que se dio de baja no
    // puede dejar una columna fantasma para siempre.
    const validas = new Set(items.map((c) => c.clave));
    columnasElegidas = (preferencias.columnas_resultado || [])
      .filter((c) => validas.has(c));
  } catch {
    columnasOfrecidas = [];
    columnasElegidas = [];
  }
}

/* Resuelve los atributos del conjunto que ya está en pantalla. No vuelve a
   consultar: los `id_persona` son los del resultado que se está mirando. */
async function resolverColumnas(resultado) {
  if (!columnasElegidas.length || !resultado?.items?.length) {
    valoresDeColumnas = {};
    return;
  }
  try {
    const { items } = await api.atributos.deResultados(
      resultado.items.map((i) => i.id_persona));
    valoresDeColumnas = items;
  } catch {
    valoresDeColumnas = {};
  }
}

function abrirElegirColumnas() {
  if (!columnasOfrecidas.length) {
    toast('No hay atributos del catálogo para mostrar como columna.', 'warn');
    return;
  }
  const caja = modal({
    titulo: 'Columnas de la lista',
    cuerpo: `
      <p class="small">Se agregan sobre el resultado que ya está en pantalla:
      elegir columnas <strong>no vuelve a correr la consulta</strong>.</p>
      <div class="finalidades">
        ${columnasOfrecidas.map((c) => `
          <label class="finalidad">
            <input type="checkbox" value="${esc(c.clave)}"
                   ${columnasElegidas.includes(c.clave) ? 'checked' : ''} />
            <span><span class="f-titulo">${esc(c.etiqueta)}</span>
                  <span class="f-desc">${esc(c.clave)}</span></span>
          </label>`).join('')}
      </div>
      <div class="field-hint">Los atributos marcados como categoría especial
      no se ofrecen: verlos de a uno en una ficha no es lo mismo que verlos
      en una planilla de doscientas filas.</div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Aplicar', clase: 'btn-orange', onClick: async (c) => {
        columnasElegidas = $$('input[type=checkbox]', c)
          .filter((i) => i.checked).map((i) => i.value);
        cerrarModal();
        try { await api.preferenciasDeUsuario.guardar(columnasElegidas); }
        catch { toast('No se pudo recordar la selección.', 'warn'); }
        await resolverColumnas(ultimoResultado);
        pintarResultado(ultimoResultado);
      } },
    ],
  });
  return caja;
}

/* ── R7.3 y R7.6 · La ficha desde un resultado ─────────────────── */

/* Sin salir de la pantalla y sin perder el resultado: es un modal encima de
   la lista, y cerrarlo no vuelve a consultar nada —`ultimoResultado` no se
   toca—. Y **sin nombre, documento, correo ni celular**: la consulta
   devuelve un conjunto seudonimizado a propósito, y reidentificar es un
   acto deliberado que queda registrado. Si la ficha mostrara el nombre con
   un clic, esa auditoría dejaría de reflejar quién vio los datos de quién.

   La evidencia viaja **desde el resultado**: cada individuo del ranking ya
   trae los `respuesta_id` que lo justificaron, y la ficha los pasa al
   servidor, que devuelve el texto guardado y solo si es de esta persona.
   Recalcularla con el criterio daría otra cosa que lo que el analista tiene
   en pantalla, y la ficha tiene que explicar *este* resultado. */
async function abrirFicha(item) {
  const idPersona = item.id_persona;
  const idsEvidencia = (item.evidencias || [])
    .map((e) => e.respuesta_id).filter((i) => i != null);
  const caja = modal({
    titulo: 'Ficha del panelista',
    ancho: '820px',
    cuerpo: cargando('20vh'),
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
  try {
    const [ficha, estudios] = await Promise.all([
      api.panelistas.fichaSeudonima(idPersona, idsEvidencia.length
        ? { respuestas: idsEvidencia.join(',') } : {}),
      respuestas.estudiosDe(idPersona),
    ]);
    // R-LN.1 — desde acá se agrega a alguien visto en un resultado. Al
    // cambiar, la ficha se vuelve a abrir y la fila del resultado se
    // actualiza con lo que diga el servidor.
    item.lista_negra = ficha.lista_negra ?? null;
    $('.modal-body', caja).innerHTML = listaNegra.bloqueDeFicha({
      idPersona, entrada: ficha.lista_negra, actor: contexto.actor,
      alCambiar: async () => {
        await abrirFicha(item);
        if (ultimoResultado) pintarResultado(ultimoResultado);
      },
    }) + fichaHtml(ficha, item, estudios);
    activarTokens(caja);
    respuestas.activar(caja, idPersona, estudios, { prefijo: 'ficha-resp' });
    const quien = $('#ficha-quien', caja);
    if (quien) quien.onclick = () => verQuienEs(item, caja);
  } catch (error) {
    $('.modal-body', caja).innerHTML = alerta(error.message);
  }
}

/* Para un derivado, de dónde sale el dato; para el resto, quién lo cargó.
   Es lo que dice cuánto confiar en el valor: una edad derivada de la fecha
   de nacimiento no es lo mismo que una envejecida desde lo que la persona
   declaró hace tres años. */
const PROCEDENCIAS = {
  derivado: 'derivado de la fecha de nacimiento',
  envejecido: 'envejecido desde la edad declarada',
  cargado: 'cargado tal cual',
};
const ORIGENES = {
  alta: 'del alta manual', edicion: 'editado a mano',
  ingesta: 'de una importación', carga: 'de una carga sin panel',
  inscripcion: 'de la inscripción', panelista: 'corregido por el panelista',
};

const valorDeAtributo = (a) =>
  a.etiqueta_valor || a.valor || (a.valor_num != null ? String(a.valor_num) : null)
  || (a.valor_fecha ? fechaCorta(a.valor_fecha) : null);

function fichaHtml(ficha, item, estudios) {
  const resuelto = nombresResueltos[ficha.id_persona];
  // SC2 — un resultado demográfico no tiene evidencia: la sección no se
  // muestra en vez de quedar vacía o de decir que «no se pudo leer».
  const conEvidencia = ultimoResultado?.tipo !== 'demografica';
  return `
    <p>${token(ficha.id_persona)}
       <span class="small muted">enrolada el ${esc(fechaCorta(ficha.enrolado_en))}</span></p>
    ${resuelto ? `<div class="alert alert-info">Reidentificada en esta sesión:
        <strong>${esc(resuelto.nombre || '—')}</strong>. Quedó registrado.</div>`
      : `<div class="aviso">
      <p>Esta ficha <strong>no muestra nombre, documento, correo ni
      celular</strong>. Ver quién es es una reidentificación: pide
      confirmación y queda registrada con tu usuario y el motivo.</p>
      <div class="toolbar" style="margin-top:.5rem">
        <button class="btn btn-outline btn-sm" id="ficha-quien">Ver quién es</button>
      </div>
    </div>`}

    ${conEvidencia ? `<h4 class="ficha-titulo">Por qué aparece en este resultado</h4>
    ${evidenciaHtml(ficha.evidencia, item)}` : ''}

    <h4 class="ficha-titulo">Atributos demográficos</h4>
    ${ficha.atributos.length ? `<div class="table-wrap"><table class="tabla">
      <thead><tr><th>Atributo</th><th>Valor</th><th>Procedencia</th></tr></thead>
      <tbody>${ficha.atributos.map((a) => `
        <tr><td>${esc(a.etiqueta)}${a.es_especial
              ? ' <span class="badge">especial</span>' : ''}</td>
            <td>${valorDeAtributo(a) ? esc(valorDeAtributo(a))
              : '<span class="muted small">sin dato</span>'}</td>
            <td class="small muted">${esc(PROCEDENCIAS[a.procedencia]
              || ORIGENES[a.origen] || a.procedencia || a.origen || '')}</td>
        </tr>`).join('')}</tbody>
    </table></div>` : '<p class="small muted">Sin atributos cargados.</p>'}
    <p class="field-hint">Sexo, localidad y tramo etario juntos pueden señalar
      a una persona en un panel chico: la ficha no es reidentificación, pero
      tampoco es anónima.</p>

    <h4 class="ficha-titulo">Paneles</h4>
    <p>${ficha.paneles.length
      ? ficha.paneles.map((p) => esc(p.nombre)).join(' · ')
      : '<span class="small muted">No integra ningún panel.</span>'}</p>

    <h4 class="ficha-titulo">Origen</h4>
    ${pintarOrigen(ficha.origen, { compacto: true })}

    <h4 class="ficha-titulo">Respuestas procesadas</h4>
    ${respuestas.seccionHtml(estudios, { prefijo: 'ficha-resp' })}`;
}

/* La evidencia con el criterio que justificó y su veredicto. El texto sale
   del servidor; el veredicto, del resultado que se está mirando. */
function evidenciaHtml(evidencia, item) {
  const items = evidencia?.items || [];
  if (!items.length) {
    return `<p class="small muted">${(item.evidencias || []).length
      ? 'No se pudo leer la evidencia de este resultado.'
      : 'El resultado no trae evidencia semántica para esta persona (por '
        + 'ejemplo, en modo laxo sin respuesta que cumpla el criterio).'}</p>`;
  }
  const criterioDe = (respuestaId) => (item.criterios || []).find(
    (c) => c.evidencia && c.evidencia.respuesta_id === respuestaId);
  return items.map((e) => {
    const c = criterioDe(e.respuesta_id);
    const v = c ? (VEREDICTOS[c.veredicto] || { etiqueta: c.veredicto, clase: '' }) : null;
    return `<div class="evidencia" style="margin-bottom:.6rem">
      ${c ? `<div class="small" style="margin-bottom:.3rem">
          <span class="est ${v.clase}">${esc(v.etiqueta)}</span>
          criterio <strong>${esc(c.criterio)}</strong></div>` : ''}
      <div class="procedencia">${esc(e.estudio || '')} · ${esc(e.codigo || '')}${
        e.fecha_campo ? ` · ${esc(fechaCorta(e.fecha_campo))}` : ''}</div>
      <div class="small muted" style="margin-bottom:.3rem">${esc(e.pregunta || '')}</div>
      <div>«${esc(e.respuesta || '')}»</div>
      <div class="small muted mono embebido">${esc(e.texto_embebido || '')}</div>
    </div>`;
  }).join('') + (evidencia.descartadas
    ? `<p class="small muted">${evidencia.descartadas} evidencia(s) no
       corresponden a esta persona y no se muestran.</p>` : '');
}

/* La reidentificación de siempre, para una sola persona. No es un camino
   nuevo: es el mismo `POST /reidentificacion`, con el mismo motivo que
   «Ver quiénes son», y queda registrada igual. */
async function verQuienEs(item, caja) {
  const ok = window.confirm(
    'Ver quién es deshace la seudonimización de esta persona. Queda '
    + 'registrado con tu usuario, la fecha y el motivo. ¿Seguir?');
  if (!ok) return;
  try {
    const resuelto = await api.reidentificacion.resolver([item.id_persona], 'consulta');
    resuelto.items.forEach((p) => { nombresResueltos[p.id_persona] = p; });
    const persona = nombresResueltos[item.id_persona];
    const destino = $('#ficha-quien', caja)?.closest('.aviso');
    if (destino && persona) {
      destino.outerHTML = `<div class="alert alert-info">Reidentificada:
        <strong>${esc(persona.nombre || '—')}</strong>. Quedó registrado.</div>`;
    }
    // La lista de abajo también la muestra, como después de «Ver quiénes son».
    pintarResultado(ultimoResultado);
    toast('Reidentificada. Queda registrado.', 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
}

function abrirDetalle(item) {
  const nombre = nombresResueltos[item.id_persona]?.nombre;
  modal({
    titulo: nombre || 'Persona del ranking',
    ancho: '760px',
    cuerpo: `
      <dl class="kv">
        <dt>Identificador</dt><dd>${token(item.id_persona)}</dd>
        <dt>Estado</dt><dd>${estadoHtml(item)}</dd>
        <dt>Puntaje combinado</dt><dd class="mono">${item.puntaje.toFixed(4)}</dd>
        <dt>Confianza</dt><dd>${item.confianza}${item.mejor_distancia != null
          ? ` <span class="small muted">(mejor distancia ${item.mejor_distancia})</span>` : ''}</dd>
      </dl>
      <h4 style="margin:1.25rem 0 .6rem">Criterio por criterio</h4>
      ${item.criterios.map((c) => {
        const v = VEREDICTOS[c.veredicto] || { etiqueta: c.veredicto, clase: '' };
        return `<div class="card" style="margin-bottom:.7rem"><div class="card-body">
          <div class="fila-criterio">
            <div><strong>${esc(c.criterio)}</strong>
              <span class="badge">${esc(c.tipo)}</span></div>
            <span class="est ${v.clase}">${esc(v.etiqueta)}</span>
          </div>
          <div class="small muted" style="margin:.4rem 0 .2rem">${esc(c.razon || '')}</div>
          ${(c.evidencias_evaluadas || []).length > 1 || c.contradiccion ? `<div class="small" style="margin:.2rem 0">
            ${(c.evidencias_evaluadas || []).map((ev) => {
              const vv = VEREDICTOS[ev.veredicto] || { etiqueta: ev.veredicto, clase: '' };
              return `<div><span class="est ${vv.clase}">${esc(vv.etiqueta)}</span>
                ${esc((ev.valor_texto || '').slice(0, 80))}${ev.repeticiones > 1
                  ? ` <span class="muted">(el mismo texto en ${ev.repeticiones} respuestas${
                    ev.personas_en_la_unidad > 1 ? ` de ${ev.personas_en_la_unidad} personas` : ''
                  }: se verificó una vez)</span>` : ''}</div>`;
            }).join('')}</div>` : ''}
          <div class="small mono muted">puntaje ${c.puntaje} · peso ${c.peso}${
            c.distancia != null ? ` · distancia ${c.distancia}` : ''}${
            c.relevancia != null ? ` · relevancia ${c.relevancia}` : ''}</div>
          ${c.aviso_polaridad ? `<div class="alert alert-warn" style="margin-top:.6rem">
            El verificador dijo que cumple, pero la evidencia tiene marcas de
            negación. Vale la pena leerla.</div>` : ''}
          ${c.evidencia ? `<div class="evidencia" style="margin-top:.6rem">
            <div class="procedencia">${esc(c.evidencia.estudio || '')} ·
              ${esc(c.evidencia.pregunta_codigo || '')}${
                c.evidencia.fecha_campo ? ` · ${fechaCorta(c.evidencia.fecha_campo)}` : ''}</div>
            <div class="small muted" style="margin-bottom:.3rem">
              ${esc(c.evidencia.pregunta_texto || '')}</div>
            <div>«${esc(c.evidencia.valor_texto || '')}»</div>
          </div>` : ''}
        </div></div>`;
      }).join('')}`,
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
}

function pintarPuente(resultado) {
  const puente = resultado.puente || {};
  return `<div class="card"><div class="card-body">
    <dl class="kv">
      <dt>Puente entre stores</dt>
      <dd><strong>${esc(puente.estrategia || 'no aplica')}</strong>
        <div class="small muted" style="font-weight:500">${esc(puente.motivo || '')}</div>
        <div class="small muted" style="font-weight:500">
          Gate aplicado: <code>${esc(puente.gate || '—')}</code>
          ${puente.personas_en_segmento != null
            ? ` · ${puente.personas_en_segmento} persona(s) habilitadas en el segmento` : ''}
        </div>
      </dd>
    </dl>
  </div></div>`;
}

function pintarDegradaciones(resultado) {
  if (!resultado.degradaciones?.length) return '';
  return resultado.degradaciones.map((d) => `
    <div class="alert alert-warn">
      <strong>${esc(d.etapa)} ${d.parcial ? 'incompleta' : 'degradada'}</strong>
      (${esc(d.proveedor)}${d.criterio ? ` · ${esc(d.criterio)}` : ''}).
      ${esc(d.motivo)} — ${esc(d.consecuencia)}
    </div>`).join('');
}

/* R-VER.6/7 — un ranking parcialmente sin verificar no es un resultado
   completo, y tiene que verse arriba, no solo en el diagnóstico. */
function pintarVerificacionIncompleta(resultado) {
  const v = resultado.verificacion;
  if (!v || v.completa || !v.evidencias) return '';
  const motivos = Object.entries(v.por_fallo || {})
    .map(([fallo, n]) => `${n} porque ${FALLOS[fallo] || fallo}`).join('; ');
  return `<div class="alert alert-error">
      <strong>Verificación incompleta.</strong>
      ${v.sin_verificar} de ${v.evidencias} evidencia(s) quedaron sin verificar
      (${esc(motivos)}). ${v.personas_con_pendientes} persona(s) del ranking
      tienen evidencias pendientes y figuran con confianza baja: no las des por
      validadas. Las evidencias sin verificar no excluyen a nadie ni cuentan
      como cumplimiento.
      ${v.presupuesto_agotado ? ' Se agotó el tiempo de verificación: probá con un top-k más chico.' : ''}
    </div>`;
}

function pintarExcluidos(resultado) {
  if (!resultado.excluidos?.length) return '';
  /* R-CS — quien solo tenía evidencia irrelevante no fue juzgado contra el
     criterio: no habló del tema. Listarlos uno por uno tapa a los que sí
     importan (los que contradicen), así que van en una línea. */
  const sinPertinente = resultado.excluidos.filter((e) => e.motivo === 'sin_evidencia_pertinente');
  const resto = resultado.excluidos.filter((e) => e.motivo !== 'sin_evidencia_pertinente');
  return `<div class="card">
    <div class="card-header">
      <span class="card-header-title">Excluidos — ${resultado.excluidos.length}</span>
      <span class="small muted">Por qué no están en el ranking</span>
    </div>
    <div class="card-body tight">
    ${sinPertinente.length ? `<p class="small" style="padding:.75rem 1.5rem 0">
      <span class="est est-inactivo">Sin evidencia pertinente</span>
      ${sinPertinente.length} persona(s): sus respuestas se revisaron y no hablan del
      criterio. No contradicen nada; simplemente no aportan.</p>` : ''}
    ${resto.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Persona</th><th>Motivo</th><th>Criterio</th><th>Evidencia</th></tr></thead>
      <tbody>${resto.map((e) => {
        const v = VEREDICTOS[e.motivo] || { etiqueta: e.motivo, clase: '' };
        return `<tr>
          <td>${token(e.id_persona)}</td>
          <td><span class="est ${v.clase}">${esc(v.etiqueta)}</span>${e.contradiccion
            ? '<div class="small" style="color:var(--warn,#b45309)" title="Tiene evidencia que cumple y evidencia que contradice: manda la contradicción.">se contradice</div>' : ''}</td>
          <td class="small">${esc(e.criterio || '')}</td>
          <td class="small">${esc(e.evidencia || '—')}</td>
        </tr>`;
      }).join('')}</tbody></table></div>` : ''}</div>
  </div>`;
}

function pintarDiagnostico(resultado) {
  const d = resultado.diagnostico || {};
  return `<div class="card">
    <div class="card-header">
      <span class="card-header-title">Diagnóstico</span>
      <span class="small muted">${d.ms_total} ms en total</span>
    </div>
    <div class="card-body tight">
      <div class="small muted" style="padding:0 0 .5rem">
        Reranker: <code>${esc(d.reranker || '—')}</code> ·
        Verificador: <code>${esc(d.verificador || '—')}</code> ·
        Criterio embebido como <code>${esc(d.tipo_embedding_criterio || '—')}</code> ·
        Store semántico abierto: ${d.abrio_semantica ? 'sí' : 'no'}
        ${resultado.costo ? ` · Costo de esta consulta: <strong>${fmtUsd(resultado.costo.usd)}</strong>` : ''}
        ${d.ejecucion_id ? ` · Ejecución <code>${esc(d.ejecucion_id)}</code>` : ''}
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Etapa</th><th>ms</th><th>Detalle</th></tr></thead>
        <tbody>${(d.etapas || []).map((e) => `<tr>
          <td>${esc(ETAPAS[e.etapa] || e.etapa)}</td>
          <td class="mono">${e.ms}</td>
          <td class="small muted">${esc(Object.entries(e)
              .filter(([k]) => !['etapa', 'ms'].includes(k))
              .map(([k, v]) => `${k}=${v}`).join(' · '))}</td>
        </tr>`).join('')}</tbody></table></div>
      ${pintarDiagnosticoVerificacion(d)}
    </div>
  </div>`;
}

/* R-VER.9/10 — cómo corrió la verificación (lotes, subdivisiones, tokens)
   y, para un admin, el acceso al intercambio con Claude. */
function pintarDiagnosticoVerificacion(d) {
  const informes = d.verificacion || [];
  if (!informes.length) return '';
  const esAdmin = contexto.actor?.rol === 'admin';
  return `<div style="padding:.75rem 0 0">
      <div class="small td-strong" style="margin-bottom:.35rem">Verificación por lotes</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Criterio</th><th>Unidades</th><th>Sin verificar</th>
          <th>Lotes</th><th>Llamadas</th><th>Subdivisiones</th><th>Tokens</th><th>ms</th></tr></thead>
        <tbody>${informes.map((i) => `<tr>
          <td class="small">${esc(i.criterio || '—')}</td>
          <td class="mono">${i.verificadas}/${i.evidencias}</td>
          <td class="mono">${i.sin_verificar}${Object.keys(i.por_fallo || {}).length
            ? ` <span class="small muted">(${esc(Object.entries(i.por_fallo)
              .map(([f, n]) => `${f}: ${n}`).join(', '))})</span>` : ''}</td>
          <td class="mono">${i.lotes_iniciales}${i.tam_lote ? ` × ${i.tam_lote}` : ''}</td>
          <td class="mono">${i.llamadas}${i.reintentos ? ` (${i.reintentos} reintento/s)` : ''}</td>
          <td class="mono">${i.subdivisiones}</td>
          <td class="mono small">${i.tokens ? `${i.tokens.entrada} → ${i.tokens.salida}` : '—'}</td>
          <td class="mono">${i.duracion_ms}</td>
        </tr>`).join('')}</tbody></table></div>
      ${esAdmin ? `<div class="toolbar" style="margin-top:.5rem">
          <button class="btn btn-outline btn-sm" id="ver-intercambio"
                  data-ejecucion="${esc(d.ejecucion_id || '')}">
            Ver el intercambio con Claude</button>
          <span class="small muted">${d.captura_depuracion
            ? 'El modo de depuración estaba encendido en esta consulta.'
            : 'El modo de depuración estaba apagado en esta consulta: no se guardó el intercambio.'}</span>
        </div>` : ''}
    </div>`;
}

/* R-VER.10 — solicitud y respuesta enfrentadas, por lote y por intento. */
async function verIntercambio(ejecucionId) {
  const d = ultimoResultado?.diagnostico || {};
  if (!d.captura_depuracion) {
    modal({
      titulo: 'Intercambio con Claude',
      cuerpo: `<div class="alert alert-info">El modo de depuración
        (<code>VERIFICACION_DEPURACION</code>) estaba <strong>apagado</strong>
        cuando corrió esta consulta, así que no se guardó lo que se mandó ni lo
        que volvió. No es que no haya habido intercambio. Para capturarlo, hay
        que encenderlo y volver a correr la consulta (y apagarlo después).</div>`,
      acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
    });
    return;
  }
  let salida;
  try {
    salida = await api.consultas.capturas(ejecucionId);
  } catch (error) { toast(error.message, 'err'); return; }
  const bonito = (texto, esJson) => {
    if (texto == null) return '(sin contenido: superó el tope de la ejecución)';
    if (!esJson) return texto;
    try { return JSON.stringify(JSON.parse(texto), null, 2); } catch { return texto; }
  };
  const marca = (truncada) => (truncada
    ? '<span class="est est-pendiente" title="Superó el tope de tamaño y se recortó">truncada</span>' : '');
  modal({
    titulo: 'Intercambio con Claude',
    ancho: '1100px',
    cuerpo: salida.capturas.length ? `
      <p class="small muted">Ejecución <code>${esc(salida.ejecucion_id)}</code>.
        Los <code>[n]</code> del mensaje son locales al lote: el índice global es
        «primera evidencia + n». Las capturas vencen a los
        ${salida.dias_de_retencion} días. Sin API key ni headers.</p>
      ${salida.capturas.map((c) => `
        <div class="card" style="margin-bottom:.75rem">
          <div class="card-header">
            <span class="card-header-title">${esc(c.criterio)} · lote ${esc(c.lote)}
              ${c.lote_padre ? `<span class="small muted">(de ${esc(c.lote_padre)})</span>` : ''}
              · intento ${c.intento}</span>
            <span class="small muted">evidencias ${c.primera_evidencia}–${c.primera_evidencia + c.evidencias - 1}
              · HTTP ${c.estado_http ?? '—'} · ${esc(c.resultado)} · ${c.duracion_ms ?? '—'} ms
              ${c.omitida_por_tope ? ' · <strong>omitida por tope</strong>' : ''}</span>
          </div>
          <div class="card-body" style="display:grid;grid-template-columns:1fr 1fr;gap:.75rem">
            <div><div class="small td-strong">Solicitud ${marca(c.solicitud_truncada)}
                <span class="muted">${c.solicitud_bytes} B</span></div>
              <pre class="small" style="max-height:340px;overflow:auto;white-space:pre-wrap">${esc(bonito(c.solicitud, true))}</pre></div>
            <div><div class="small td-strong">Respuesta ${marca(c.respuesta_truncada)}
                <span class="muted">${c.respuesta_bytes} B${c.respuesta_es_json ? '' : ' · no es JSON'}</span></div>
              <pre class="small" style="max-height:340px;overflow:auto;white-space:pre-wrap">${esc(bonito(c.respuesta_api, c.respuesta_es_json))}</pre></div>
          </div>
        </div>`).join('')}`
      : `<div class="alert alert-info">${esc(salida.explicacion)}</div>`,
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
}

/* ── Reidentificación y exportación ─────────────────────────────── */

async function verNombres() {
  if (!ultimoResultado?.items?.length) return;
  const ok = await confirmar({
    titulo: 'Ver quiénes son',
    textoOk: 'Ver los nombres',
    claseOk: 'btn-dark',
    cuerpo: `<p>El resultado de una consulta son identificadores opacos. Traducirlos
      a personas es lo que deshace la seudonimización, así que la operación
      <strong>queda registrada</strong> con tu usuario, la fecha y el motivo.</p>
      <p class="small muted">Se van a resolver ${ultimoResultado.items.length}
      identificador(es).</p>`,
  });
  if (!ok) return;
  try {
    const resuelto = await api.reidentificacion.resolver(
      ultimoResultado.items.map((i) => i.id_persona), 'consulta');
    resuelto.items.forEach((p) => { nombresResueltos[p.id_persona] = p; });
    pintarResultado(ultimoResultado);
    toast(`${resuelto.items.length} persona(s) resueltas. Queda registrado.`, 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
}

async function bajarCsv() {
  try {
    // La completa no se vuelve a correr para exportar: el CSV sale de la
    // ejecución, con el ranking entero y no solo la página en pantalla.
    const salida = ultimoResultado?.alcance === 'completo'
      ? await api.consultas.ejecucion(ultimoResultado.ejecucion.ejecucion_id, { formato: 'csv' })
      // R-ALE.4 — la misma selección y el mismo orden que la pantalla.
      : await api.consultas.csv(definicionDelResultado());
    const blob = new Blob([salida.csv], { type: 'text/csv;charset=utf-8' });
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    enlace.download = salida.nombre_archivo || 'consulta.csv';
    enlace.click();
    URL.revokeObjectURL(enlace.href);
    toast(`${salida.filas} fila(s). El archivo identifica por id_persona, sin PII.`, 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
}

/* R3.10 — el CSV con datos personales.

   Solo está disponible después de reidentificar, y no porque la interfaz sea
   prolija: si exportar pudiera resolver la PII por su cuenta, habría dos
   caminos para sacarla de la bóveda y uno solo quedaría auditado. Acá se
   manda el resultado ya resuelto, y el backend registra la exportación con
   su propio motivo, distinto de haberla mirado en pantalla. */

function hayReidentificacion(resultado) {
  return (resultado?.items || []).some((i) => nombresResueltos[i.id_persona]);
}

async function bajarCsvIdentificado() {
  const items = (ultimoResultado?.items || [])
    .map((i) => nombresResueltos[i.id_persona])
    .filter(Boolean);
  if (!items.length) {
    toast('Primero usá «Ver quiénes son»: la exportación con datos parte de esa resolución.', 'err');
    return;
  }
  const ok = await confirmar({
    titulo: 'Exportar con datos personales',
    textoOk: 'Descargar el archivo',
    claseOk: 'btn-dark',
    cuerpo: `<p>El archivo va a tener <strong>nombre, documento, correo y
      celular</strong> de ${items.length} persona(s). Llevárselo a un archivo
      no es lo mismo que verlo en pantalla, así que se registra como un evento
      aparte, con tu usuario y la fecha.</p>
      <p class="small muted">No incluye fecha de nacimiento exacta ni
      observaciones.</p>`,
  });
  if (!ok) return;
  try {
    const salida = await api.exportacion.csvIdentificado(
      { items, total: items.length, no_encontrados: [] }, ultimoResultado);
    const blob = new Blob([salida.csv], { type: 'text/csv;charset=utf-8' });
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    enlace.download = salida.nombre_archivo;
    enlace.click();
    URL.revokeObjectURL(enlace.href);
    toast(`${salida.personas} persona(s). La exportación quedó registrada.`, 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
}

/* R3.11 — el resultado como panel de trabajo.

   El panel es una foto: guarda la definición que lo originó para poder
   rastrear de dónde salió su composición, pero no se actualiza solo si la
   consulta cambia. */

async function crearPanelDesdeConsulta() {
  if (!ultimoResultado?.items?.length) {
    toast('El resultado está vacío: no hay panel que crear.', 'err');
    return;
  }
  // R-LN.2 — los de la lista negra quedan afuera por defecto; quien
  // gestiona la lista puede incluirlos (igual no se los puede convocar).
  const enListaNegra = ultimoResultado.items.filter((i) => i.lista_negra).length;
  modal({
    titulo: `Crear un panel con estas ${ultimoResultado.items.length} personas`,
    cuerpo: `
      <p class="small muted">Se va a dar de alta una membresía por cada
      individuo del resultado. Quien ya sea miembro no se duplica. El panel
      queda con la definición de esta consulta anotada, como una foto: no se
      actualiza solo.</p>
      ${enListaNegra ? `<div class="aviso">
        <p><strong>${enListaNegra} persona(s) del resultado están en la lista negra</strong>
        y quedan afuera del panel.</p>
        ${listaNegra.puedeGestionar(contexto.actor) ? `<label class="check">
          <input type="checkbox" name="incluir_lista_negra" /> Incluirlas igual (no se
          las puede convocar)</label>` : ''}
      </div>` : ''}
      <div class="form-group"><label>Nombre del panel</label>
        <input class="finput" name="nombre" placeholder="Tomadores de fernet — set A"></div>
      <div class="form-group"><label>Descripción</label>
        <textarea class="finput" name="descripcion" rows="2"></textarea></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn', onClick: cerrarModal },
      {
        texto: 'Crear el panel', clase: 'btn-primary',
        onClick: async (contenedor) => {
          const datos = leerFormulario(contenedor);
          if (!datos.nombre?.trim()) { toast('El panel necesita un nombre.', 'err'); return; }
          try {
            const panel = await api.panelDesdeConsulta(
              datos.nombre.trim(), ultimoResultado, definicionDelResultado(), datos.descripcion,
              { incluirListaNegra: Boolean($('[name="incluir_lista_negra"]', contenedor)?.checked) });
            cerrarModal();
            toast(`Panel «${panel.nombre}» creado con ${panel.miembros} miembros.`
              + (panel.excluidos_lista_negra
                ? ` ${panel.excluidos_lista_negra} quedaron afuera por estar en la lista negra.` : ''), 'ok');
            if (panel.aviso) toast(panel.aviso.mensaje, 'aviso');
          } catch (error) { toast(error.message, 'err'); }
        },
      },
    ],
  });
}

/* R-ALE.3 — de quiénes se toma la audiencia: la selección que se ve o, en una
   demográfica, todo el segmento. Es la misma elección para crear una encuesta
   y para agregarle gente a una que ya existe (R-AU.2). */
function opcionesDeAudiencia(resultado, { conCantidad = false } = {}) {
  const demografica = resultado.tipo === 'demografica';
  const sorteo = resultado.seleccion?.modo === 'aleatorio';
  const mostradas = resultado.items.length;
  return `<div class="form-group" data-opciones-audiencia><label>Con quiénes</label>
      <label class="check"><input type="radio" name="audiencia" value="seleccion" checked />
        ${conCantidad ? `Una cantidad, en el orden de la selección:
          <input type="number" name="cantidad" min="1" value="${mostradas}"
                 style="width:6rem;display:inline-block" />`
          : `Las ${mostradas} de la selección`}
        <span class="small muted">(${sorteo ? 'sorteadas con la semilla '
          + `<code>${esc(resultado.seleccion.semilla)}</code>` : 'las mejores del ranking'})</span></label>
      ${demografica ? `<label class="check"><input type="radio" name="audiencia"
          value="segmento_completo" /> Todo el segmento (${resultado.total} personas)</label>` : ''}
      <div class="field-hint">${demografica
        ? 'Nunca las primeras por nombre: el nombre está asociado al sexo y a la generación.'
        : 'Por ranking son las que mejor cumplen; aleatorio, un sorteo entre las que cumplen.'}
        Quien está en la lista negra o no tiene consentimiento de contacto queda afuera.</div>
    </div>`;
}

function audienciaElegida(caja) {
  const opcion = $('[name="audiencia"]:checked', caja)?.value || 'seleccion';
  if (opcion === 'segmento_completo') return { segmento_completo: true };
  const cantidad = Number($('[name="cantidad"]', caja)?.value || 0);
  return cantidad ? { cantidad } : {};
}

/* R-EU.5 — «crear encuesta con estos panelistas»: un estudio a medida sin
   armar un panel. La audiencia es la foto de la selección vigente (R-ALE.3)
   o de todo el segmento; la lista negra y quien no tiene consentimiento de
   contacto quedan afuera, y el servidor dice cuántos. Los datos del estudio
   son el formulario común (R-AU.3). */
async function crearEncuestaDesdeConsulta() {
  if (!ultimoResultado?.items?.length) {
    toast('El resultado está vacío: no hay audiencia para una encuesta.', 'err');
    return;
  }
  const estudio = await import('../estudio.js');
  let datos = null;
  const caja = modal({
    titulo: 'Crear una encuesta desde este resultado',
    ancho: '640px',
    cuerpo: `
      <div id="enc-alerta"></div>
      <p class="small muted">Es una encuesta <strong>independiente</strong>: no se asocia a
      ningún panel. Su audiencia es la <strong>foto</strong> de la selección —la consulta no
      se vuelve a ejecutar— y queda registrado cómo se armó (modo y semilla).</p>
      ${opcionesDeAudiencia(ultimoResultado)}
      ${estudio.campos({}, { etiquetaNombre: 'Nombre de la encuesta',
                             ejemploNombre: 'Estudio a medida — fernet' })}`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Crear la encuesta', clase: 'btn-orange', onClick: async (contenedor) => {
          const elegido = datos.valor();
          if (!elegido.nombre) { toast('La encuesta necesita un nombre.', 'err'); return; }
          try {
            const { nombre, ...resto } = elegido;
            const encuesta = await api.encuestas.desdeConsulta(
              nombre, ultimoResultado, definicionDelResultado(), {
                ...resto, ...audienciaElegida(contenedor) });
            cerrarModal();
            const a = encuesta.audiencia;
            toast(`Encuesta «${encuesta.nombre}» creada con ${a.convocados} convocado(s).`
              + (a.en_lista_negra ? ` ${a.en_lista_negra} afuera por la lista negra.` : '')
              + (a.sin_consentimiento ? ` ${a.sin_consentimiento} sin consentimiento de contacto.` : '')
              + (a.aviso ? ` ${a.aviso}` : ''),
              'ok');
            contexto.irA('encuestas', { encuestaId: encuesta.id });
          } catch (error) {
            $('#enc-alerta', contenedor).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  datos = estudio.activar(caja);
}

/* R-AU.2 (D90) — «Agregar a la encuesta X»: una cantidad (sorteada con
   semilla, o según el modo de una semántica) o todo el segmento. Entra por
   el mismo camino que convocar, sin repetir a quien ya estaba, y queda
   registrado en la encuesta. */
/* D100 · R-AUD.3 — el agregado grande, en segundo plano. Su avance es el
   estado (es una sola transacción: todas o ninguna). */
const ESTADOS_DE_AGREGADO = {
  encolado: 'En cola', procesando: 'Agregando', terminado: 'Terminado', fallido: 'Falló',
};
async function seguirAgregado(encuestaId, trabajo, caja) {
  let t = trabajo;
  for (;;) {
    $('#agregar-resultado', caja).innerHTML = `<p class="small" data-agregado-diferido>
      ${esc(ESTADOS_DE_AGREGADO[t.estado] || t.estado)} · ${t.personas} personas, en segundo
      plano. Podés cerrar esta ventana: el agregado sigue y queda registrado en la encuesta.</p>`;
    if (t.estado === 'terminado') return t.resultado;
    if (t.estado === 'fallido') {
      throw new Error(`El agregado no se completó y no entró nadie: ${t.error || 'sin detalle'}. `
        + 'Podés volver a intentarlo.');
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 2000); });
    if (!caja.isConnected) return null;
    // eslint-disable-next-line no-await-in-loop
    t = await api.encuestas.trabajoDeAudiencia(encuestaId, t.id);
  }
}

function agregarALaEncuesta() {
  if (!agregandoA || !ultimoResultado?.items?.length) {
    toast('El resultado está vacío: no hay a quién agregar.', 'err');
    return;
  }
  modal({
    titulo: `Agregar a la encuesta «${agregandoA.nombre}»`,
    ancho: '600px',
    cuerpo: `<div id="agregar-alerta"></div>
      ${opcionesDeAudiencia(ultimoResultado, { conCantidad: true })}
      <div id="agregar-resultado"></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: async (c) => {
          const boton = $('.modal-foot .btn-orange', c);
          boton.disabled = true;
          try {
            let salida = await api.encuestas.agregarAudiencia(agregandoA.id, {
              resultado: ultimoResultado, definicion: definicionDelResultado(),
              ...audienciaElegida(c) });
            // D100 · R-AUD.3 — por encima del umbral corre en segundo plano:
            // se sigue su estado hasta que termina (todas o ninguna).
            // D106 — si el segmento guardado de la consulta había vencido, se
            // recalculó: lo agregado puede no ser exactamente lo que se vio.
            const avisoDeSegmento = salida.aviso;
            if (salida.diferido) salida = await seguirAgregado(agregandoA.id, salida.trabajo, c);
            if (!salida) return; // se cerró la ventana: el agregado sigue solo
            $('#agregar-alerta', c).innerHTML = (salida.ya_registrado ? alerta(
              'Esta misma selección ya se había agregado: no se volvió a registrar.', 'info') : '')
              + (avisoDeSegmento ? `<div data-aviso-segmento>${alerta(avisoDeSegmento, 'info')}</div>`
                : '');
            $('#agregar-resultado', c).innerHTML = `<div class="resultado" data-agregado>
                <div class="r"><div class="r-num" data-agregadas>${salida.agregadas}</div>
                  <div class="r-label">Entraron</div></div>
                <div class="r"><div class="r-num">${salida.en_la_seleccion}</div>
                  <div class="r-label">En la selección</div></div>
                <div class="r"><div class="r-num">${salida.convocados}</div>
                  <div class="r-label">Audiencia total</div></div></div>
              <ul class="small" data-afuera>${Object.entries(salida.excluidas || {})
                .filter(([, n]) => n).map(([m, n]) => `<li data-motivo="${esc(m)}">${n} — ${esc(
                  (salida.etiquetas || {})[m] || m)}</li>`).join('')}</ul>
              ${salida.semilla ? `<p class="small muted">Semilla <code>${esc(salida.semilla)}</code>:
                queda registrada en la encuesta.</p>` : ''}`;
            boton.textContent = 'Ir a la encuesta';
            boton.disabled = false;
            boton.onclick = () => {
              const id = agregandoA.id;
              agregandoA = null;
              cerrarModal();
              contexto.irA('encuestas', { encuestaId: id });
            };
          } catch (error) {
            boton.disabled = false;
            $('#agregar-alerta', c).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
}

/* ── Consultas guardadas ────────────────────────────────────────── */

function abrirGuardar() {
  if (!definicion.criterios.length) {
    toast('Armá la consulta antes de guardarla.', 'err');
    return;
  }
  modal({
    titulo: 'Guardar consulta',
    cuerpo: `
      <div class="alert alert-info">
        Se guarda la <strong>definición</strong>, no el resultado: volver a
        correrla vuelve a pasar por el gate de consentimiento con el padrón de
        hoy.
      </div>
      <div class="form-group"><label>Nombre</label>
        <input type="text" name="nombre" placeholder="Fernet en Montevideo" /></div>
      <div class="form-group"><label>Para qué es</label>
        <textarea class="finput" name="descripcion" rows="2"></textarea></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar', clase: 'btn-orange', onClick: async (caja) => {
          const datos = leerFormulario(caja);
          if (!datos.nombre) { toast('Ponele un nombre.', 'err'); return; }
          try {
            await api.consultas.guardar(datos.nombre, definicion, datos.descripcion);
            cerrarModal();
            toast('Consulta guardada.', 'ok');
            contexto.irA('consultas');
          } catch (error) {
            toast(error.message, 'err');
          }
        } },
    ],
  });
}

async function cargarGuardada(evento) {
  const id = evento.target.value;
  if (!id) return;
  try {
    const guardada = await api.consultas.verGuardada(id);
    definicion = { ...definicion, ...guardada.definicion };
    ultimoResultado = null;
    contexto.irA('consultas');
    toast(`Cargada «${guardada.nombre}».`, 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
}
