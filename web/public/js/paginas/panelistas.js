/* Panelistas — listado, alta con dedup y ficha de la bóveda.
   Cubre R1.1, R1.2 y R1.3 desde la interfaz. */

import * as api from '../api.js';
import * as consentimiento from '../consentimiento.js';
import * as catalogo from '../catalogo.js';
import * as respuestas from '../respuestas.js';
import { pintarCargas } from '../origen.js';
import { editorDeClientes } from '../clientes.js';
import * as estudio from '../estudio.js';
import * as listaNegra from '../lista_negra.js';
import {
  buscadorDePagina, esc, encabezado, consentimientos, token, vacio, cargando, toast,
  modal, cerrarModal, leerFormulario, confirmar, activarTokens, fechaCorta,
  fechaHora, hace, estado, alerta,
} from '../ui.js';

// D108 — busca en lo suyo si ya se cambió de página.
const pantalla = buscadorDePagina();
const { $, $$ } = pantalla;

/* R5.7.d — la versión del texto que se guarda con cada consentimiento.

   Antes era una constante en el código. Eso convertía al consentimiento en
   una cadena escrita a mano: si alguien preguntaba «¿qué aceptó exactamente
   esta persona?», la respuesta era una etiqueta que no apuntaba a ningún
   texto recuperable. Desde la Fase 5 la base rechaza otorgar con una versión
   que no esté publicada y activa, así que la pantalla las lee del catálogo,
   igual que hace la landing desde R3.7.

   R7.1 — y desde la Fase 7 no se toma la más reciente en silencio: se
   muestra cuál se va a usar, se puede elegir otra si hay varias activas, y
   se puede leer el texto antes de confirmar. Lo que viaja al backend es la
   misma cadena de versión de siempre. */

async function cargarTextosActivos() {
  await consentimiento.cargar();
}

/* La versión elegida en el formulario, o la más reciente si no hay
   desplegable —porque hay una sola, o porque la finalidad no se marcó—. */
function VERSION(finalidad = 'contacto_participacion', contenedor = document) {
  const select = contenedor.querySelector(
    `select[data-finalidad="${finalidad}"]`);
  return (select && select.value)
    || consentimiento.versionPorDefecto(finalidad);
}

/* R4.4 — los cuatro canales, con qué significa aceptar cada uno. El de
   WhatsApp dice explícitamente que va a recibir mensajes de Equipos: es lo
   que hay que poder demostrar ante Meta si alguien reclama. */
const CANALES = [
  ['whatsapp', 'WhatsApp',
   'Recibe mensajes de Equipos en su celular para invitarla a los estudios. '
   + 'Exige celular válido.'],
  ['email', 'Correo electrónico', 'Recibe las invitaciones por correo.'],
  ['telefono', 'Teléfono', 'Acepta que la llamen.'],
  ['sms', 'SMS', 'Recibe mensajes de texto. Exige celular válido.'],
];

const ETIQUETA_CANAL = Object.fromEntries(CANALES.map(([k, v]) => [k, v]));

let filtro = { q: '', panel_id: '', sin_panel: false, carga_id: '', invalidos: false };
/* R-PAN.1 — la grilla pagina. La página vive aparte de los filtros: cambiar
   un filtro vuelve a la primera, y pasar de página los conserva. */
const TAMANOS_DE_PAGINA = [25, 50, 100];
const paginado = { desde: 0, limite: 50 };

/* R-ORG.5 — las cargas, para filtrar el listado por la de la que proviene
   cada persona. Se listan por nombre y fecha del estudio, nunca por id. */
let cargasConocidas = [];
/* boveda/0026 — los vocabularios de tipo de datos y modo de relevamiento.
   Llegan con el listado de cargas: la pantalla no tiene su propia copia. */
let opcionesDeCarga = {};
const rotuloCarga = (c) => [c.nombre, c.fecha_estudio ? fechaCorta(c.fecha_estudio) : null]
  .filter(Boolean).join(' · ');
let contexto = {};

/* R3.14 — sexo y localidad dejaron de ser texto libre: son atributos del
   catálogo, con categorías canónicas. El alta y la edición ofrecen esas
   categorías en vez de un campo abierto, que es lo que hace que las cuotas
   cierren y que un filtro por localidad devuelva siempre lo mismo. */
let catalogoDeAtributos = [];

const opcionesDe = (clave, elegido = '') => [
  `<option value="">—</option>`,
  ...catalogo.categoriasDe(catalogoDeAtributos, clave).map((c) =>
    `<option value="${esc(c.clave)}" ${c.clave === elegido ? 'selected' : ''}>${esc(c.etiqueta)}</option>`),
].join('');

const faltaEnElCatalogo = (clave) =>
  `<div class="field-hint">¿Falta una opción? Se agrega en
   <strong>Configuración → Atributos demográficos</strong>: el vocabulario es
   cerrado a propósito, para que las cuotas cierren.</div>`;

export async function render(main, ctx) {
  pantalla.usar(main);
  contexto = ctx;
  if (ctx.contexto?.idPersona) return renderFicha(main, ctx.contexto.idPersona);

  const [{ items: paneles }, delCatalogo, { items: cargasDisponibles, opciones }] = await Promise.all([
    api.paneles.listar(), catalogo.cargar(),
    api.cargas.listar().catch(() => ({ items: [] })), cargarTextosActivos(),
  ]);
  catalogoDeAtributos = delCatalogo;
  cargasConocidas = cargasDisponibles;
  opcionesDeCarga = opciones || {};

  main.innerHTML = encabezado('Panelistas', 'de la bóveda',
    'Alta con deduplicación, consentimiento por finalidad y ficha de cada persona.') + `
    <div class="card">
      <div class="card-header">
        <div class="toolbar" style="flex:1">
          <div class="buscador">
            <input type="text" id="q" placeholder="Buscar por nombre, email, documento o id de origen…"
                   value="${esc(filtro.q)}" />
          </div>
          <select class="fselect" id="f-panel" style="width:auto">
            <option value="">Todos los paneles</option>
            <option value="__sin__" ${filtro.sin_panel ? 'selected' : ''}>— Sin panel —</option>
            ${paneles.map((p) => `<option value="${p.id}" ${String(filtro.panel_id) === String(p.id) ? 'selected' : ''}>${esc(p.nombre)}</option>`).join('')}
          </select>
          <select class="fselect" id="f-carga" style="width:auto"
                  title="De qué carga provienen (creadas o reutilizadas en ella)">
            <option value="">Todas las cargas</option>
            ${cargasConocidas.map((c) => `<option value="${c.id}" ${String(filtro.carga_id) === String(c.id) ? 'selected' : ''}>${esc(rotuloCarga(c))}</option>`).join('')}
          </select>
          <button class="btn btn-outline btn-sm" id="editar-estudio"
                  style="${filtro.carga_id ? '' : 'display:none'}">Datos del estudio</button>
          <label class="check small" title="Nombre sin letras, o documento, correo, celular o id de plataforma sin ninguna letra ni dígito («......»)">
            <input type="checkbox" id="f-invalidos" ${filtro.invalidos ? 'checked' : ''} />
            Con identificadores inválidos</label>
        </div>
      </div>
      <div class="card-body tight"><div id="tabla">${cargando()}</div></div>
    </div>`;

  $('#ph-acciones').innerHTML = `
    <button class="btn btn-outline" id="cargar">Cargar panelistas</button>
    <button class="btn btn-orange" id="nuevo">+ Enrolar panelista</button>`;
  $('#nuevo').onclick = () => abrirAlta(paneles);
  $('#cargar').onclick = () => abrirCarga();

  let temporizador;
  $('#q').oninput = (e) => {
    clearTimeout(temporizador);
    filtro.q = e.target.value;
    paginado.desde = 0;
    temporizador = setTimeout(cargarTabla, 280);
  };
  // R3.13.e — «sin panel» es la gente que entró por una carga externa y a la
  // que nadie incorporó todavía. Sin filtro se mezcla con el resto.
  $('#f-panel').onchange = (e) => {
    filtro.sin_panel = e.target.value === '__sin__';
    filtro.panel_id = filtro.sin_panel ? '' : e.target.value;
    paginado.desde = 0;
    cargarTabla();
  };
  // R-ORG.5 — por carga: quienes provienen de ella, creados o reutilizados.
  $('#f-carga').onchange = (e) => {
    filtro.carga_id = e.target.value;
    $('#editar-estudio').style.display = filtro.carga_id ? '' : 'none';
    paginado.desde = 0;
    cargarTabla();
  };
  // PEDIDO encuestas sin convocatoria — quienes entraron con un nombre o un
  // identificador sin letras ni dígitos. Se listan para revisarlos y decidir
  // desde la ficha; no se borran solos.
  $('#f-invalidos').onchange = (e) => {
    filtro.invalidos = e.target.checked;
    paginado.desde = 0;
    cargarTabla();
  };
  // Se relee la carga en vez de usar la del selector: los conteos de
  // creadas y reutilizadas pudieron cambiar con una carga en curso.
  $('#editar-estudio').onclick = async () => {
    try {
      abrirDatosDelEstudio(await api.cargas.ver(filtro.carga_id));
    } catch (error) { toast(error.message, 'err'); }
  };

  await cargarTabla();
  // R-ASYNC.3 — si quedó una carga sin panel a medias, se retoma. Acá no se
  // sabe de qué carga se trata —se crea una por vez y no hay listado—, así
  // que se pregunta por la última del tipo. El estado vive en la base, no
  // en esta pestaña: por eso volver mañana, o desde otra computadora, la
  // encuentra igual.
  const { retomarCargaEnCurso } = await import('./encuestas.js');
  await retomarCargaEnCurso('carga', null, { alTerminar: cargarTabla, main });
}

const CAMPO_INVALIDO = {
  nombre: 'nombre', documento: 'documento', email: 'correo',
  celular: 'celular', id_en_origen: 'id de plataforma',
};

async function cargarTabla() {
  const contenedor = $('#tabla');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('20vh');
  const { items, total } = await api.panelistas.listar({
    q: filtro.q, panel_id: filtro.panel_id,
    limite: paginado.limite, desde: paginado.desde,
    sin_panel: filtro.sin_panel ? '1' : '',
    carga_id: filtro.carga_id,
    identificador_invalido: filtro.invalidos ? '1' : '',
  });
  // Una página que quedó más allá del final (se dio de baja gente, o cambió
  // el tamaño): se vuelve a la última que existe.
  if (!items.length && total > 0 && paginado.desde > 0) {
    paginado.desde = Math.floor((total - 1) / paginado.limite) * paginado.limite;
    return cargarTabla();
  }

  if (!items.length) {
    contenedor.innerHTML = vacio(
      filtro.invalidos ? 'Nadie tiene un nombre o un identificador sin letras ni dígitos.'
        : filtro.sin_panel ? 'Todos los individuos pertenecen a algún panel.'
        : filtro.carga_id ? 'No hay personas vinculadas a esa carga. El vínculo '
          + 'se registra desde la versión R-ORG: lo cargado antes no dejó constancia.'
        : filtro.q ? 'Ningún panelista coincide con la búsqueda.'
        : 'Todavía no hay panelistas enrolados.',
      '👤');
    return;
  }

  contenedor.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr>
        <th>Panelista</th><th>Documento</th><th>Demografía</th>
        <th>Consentimiento</th><th>Paneles</th><th>Identificador</th><th></th>
      </tr></thead>
      <tbody>${items.map((p) => `
        <tr class="${p.en_lista_negra ? 'en-lista-negra' : ''}">
          <td>
            <div class="td-strong">${esc(p.nombre || 'Sin nombre')}
              ${p.en_lista_negra ? listaNegra.marca({}) : ''}</div>
            <div class="td-muted small">${esc(p.email || '—')}</div>
            ${(p.campos_invalidos || []).length ? `<div class="small" data-invalidos>
              <span class="badge badge-off" title="Sin ninguna letra ni dígito">inválido:
              ${esc(p.campos_invalidos.map((c) => CAMPO_INVALIDO[c] || c).join(', '))}</span></div>` : ''}
          </td>
          <td class="mono">${esc(p.documento || '—')}
            ${(p.ids_en_origen || []).length ? `<div class="small muted" data-ids-en-origen
              title="Id de la plataforma de campo que coincidió con la búsqueda">${esc(
              p.ids_en_origen.join(' · '))}</div>` : ''}</td>
          <td class="small">${esc([p.sexo, p.tramo_etario, p.localidad].filter(Boolean).join(' · ') || '—')}</td>
          <td>${consentimientos(p)}</td>
          <td class="mono">${p.paneles}</td>
          <td>${token(p.id_persona)}</td>
          <td class="right"><button class="btn btn-outline btn-sm" data-ficha="${esc(p.id_persona)}">Ver ficha</button></td>
        </tr>`).join('')}
      </tbody>
    </table></div>
    ${barraDePaginas(total)}`;

  activarTokens(contenedor);
  activarPaginas(contenedor, total);
  $$('[data-ficha]', contenedor).forEach((boton) => {
    boton.onclick = () => contexto.irA('panelistas', { idPersona: boton.dataset.ficha });
  });
}

/* R-PAN.1 — «Página N de M · T panelistas», anterior/siguiente y tamaño. */
function barraDePaginas(total) {
  const paginas = Math.max(1, Math.ceil(total / paginado.limite));
  const pagina = Math.floor(paginado.desde / paginado.limite) + 1;
  return `<div class="paginacion">
    <span class="p-info" data-pagina-info>Página ${pagina} de ${paginas} · ${total} panelista${total === 1 ? '' : 's'}</span>
    <div class="toolbar">
      <select class="fselect fselect-sm" data-tamano style="width:auto" title="Panelistas por página">
        ${TAMANOS_DE_PAGINA.map((n) => `<option value="${n}" ${n === paginado.limite ? 'selected' : ''}>${n} por página</option>`).join('')}
      </select>
      <button class="btn btn-outline btn-sm" data-anterior ${pagina <= 1 ? 'disabled' : ''}>← Anterior</button>
      <button class="btn btn-outline btn-sm" data-siguiente ${pagina >= paginas ? 'disabled' : ''}>Siguiente →</button>
    </div>
  </div>`;
}

function activarPaginas(contenedor, total) {
  $('[data-anterior]', contenedor).onclick = () => {
    paginado.desde = Math.max(0, paginado.desde - paginado.limite);
    cargarTabla();
  };
  $('[data-siguiente]', contenedor).onclick = () => {
    if (paginado.desde + paginado.limite < total) paginado.desde += paginado.limite;
    cargarTabla();
  };
  $('[data-tamano]', contenedor).onchange = (e) => {
    paginado.limite = Number(e.target.value);
    paginado.desde = 0;
    cargarTabla();
  };
}

async function cambiarCanal(idPersona, canal, activar) {
  const etiqueta = ETIQUETA_CANAL[canal] || canal;
  if (!activar && !await confirmar({
    titulo: `Revocar ${etiqueta}`,
    cuerpo: `<p>Deja de ser elegible para ese canal. <strong>No afecta a los
      otros</strong> ni al consentimiento de contacto: son ejes distintos.</p>
      <p>Queda registrado con su fecha, para poder mostrar cuándo dejó de
      aceptarlo.</p>`,
    textoOk: 'Revocar',
  })) return;
  try {
    if (activar) {
      await api.canales.otorgar(idPersona, canal, VERSION());
    } else {
      await api.canales.revocar(idPersona, canal);
    }
    toast(activar ? `${etiqueta} registrado.` : `${etiqueta} revocado.`, 'ok');
    contexto.irA('panelistas', { idPersona });
  } catch (error) {
    toast(error.message, 'err');
  }
}

/* R4.4 — los canales de la persona.

   La tarjeta dice también **con qué texto** aceptó cada uno: sin eso, «aceptó
   recibir WhatsApp» es una afirmación sin respaldo, y es justo lo que hay que
   poder mostrar si Meta o la propia persona lo reclaman. */
function pintarCanales(ficha) {
  const activos = Object.fromEntries(
    (ficha.canales || []).map((c) => [c.canal, c]));
  return `<div class="table-wrap"><table>
    <thead><tr><th>Canal</th><th>Estado</th><th>Texto aceptado</th>
      <th>Origen</th><th></th></tr></thead>
    <tbody>${CANALES.map(([clave, titulo]) => {
      const preferencia = activos[clave];
      const activo = preferencia?.activa;
      return `<tr>
        <td class="td-strong">${esc(titulo)}</td>
        <td><span class="badge ${activo ? 'est-vigente' : 'badge-off'}">
          ${activo ? 'acepta' : (preferencia ? 'revocado' : 'sin registrar')}</span>
          ${clave === 'whatsapp' && ficha.sin_whatsapp ? `<span class="badge badge-off"
            data-sin-whatsapp title="${esc(`${ficha.sin_whatsapp.motivo || ''} · desde el ${
              fechaCorta(ficha.sin_whatsapp.detectado_en)}`)}">número sin WhatsApp</span>` : ''}</td>
        <td class="small mono muted">${esc(preferencia?.version_texto || '—')}</td>
        <td class="small muted">${esc(preferencia?.origen || '—')}</td>
        <td class="td-acciones">
          <button class="btn btn-outline btn-sm ${activo ? 'btn-del' : ''}"
            data-canal="${clave}" data-activar="${activo ? '0' : '1'}">
            ${activo ? 'Revocar' : 'Registrar'}</button>
        </td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>
  ${ficha.sin_whatsapp ? `<div class="alert alert-warn" style="margin:.75rem 1.5rem 0"
    data-aviso-sin-whatsapp>Meta informó el ${esc(fechaCorta(ficha.sin_whatsapp.detectado_en))}
    que su celular <strong>no tiene WhatsApp</strong>: los envíos por WhatsApp la dejan
    afuera mientras tenga ese número. Si lo corrige, la marca deja de aplicar.</div>` : ''}
  <div class="small muted" style="padding:.75rem 1.5rem">
    Para enviar por un canal hacen falta <strong>los dos ejes</strong>: el
    consentimiento de contacto y la preferencia de ese canal. Sin canal de
    entrada de WhatsApp, un «STOP» no llega solo: si alguien pide que no le
    escriban más, se revoca desde acá.</div>`;
}

/* R3.14 — los segmentadores de la persona, con su procedencia.

   Lo que importa mostrar acá, y que antes no se veía, es **de dónde sale el
   tramo etario**: derivado de la fecha de nacimiento, envejecido desde una
   edad declarada en un archivo, o cargado tal cual. Los tres valen, pero no
   valen lo mismo, y quien mira la ficha tiene que poder distinguirlos. */
const PROCEDENCIAS = {
  derivado: {
    etiqueta: 'derivado',
    detalle: 'Se calcula de la fecha de nacimiento. Es el más preciso y '
      + 'siempre está al día.',
  },
  envejecido: {
    etiqueta: 'envejecido',
    detalle: 'La base traía la edad, no la fecha. Se envejece desde la fecha '
      + 'de campo de esa carga, así que sigue al día.',
  },
  cargado: {
    etiqueta: 'cargado',
    detalle: 'Vino del archivo tal cual y queda congelado: sin fecha de '
      + 'referencia no hay desde cuándo envejecerlo.',
  },
};

function pintarAtributos(ficha) {
  const items = ficha.atributos || [];
  if (!items.length) {
    return `<div class="small muted" style="padding:1rem 1.5rem">
      Esta persona no tiene ningún atributo cargado. No entra en filtros
      demográficos ni cuenta para ninguna cuota: no se sabe dónde va.</div>`;
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th>Atributo</th><th>Valor</th><th>Origen</th><th>Del archivo</th></tr></thead>
    <tbody>${items.map((a) => {
      const procedencia = PROCEDENCIAS[a.procedencia];
      return `<tr>
        <td class="td-strong">${esc(a.etiqueta)}
          ${a.es_especial ? '<span class="badge badge-off">especial</span>' : ''}</td>
        <td>${esc(a.etiqueta_valor ?? a.valor ?? '—')}
          ${procedencia ? `<span class="badge badge-off" title="${esc(procedencia.detalle)}"
            >${procedencia.etiqueta}</span>` : ''}</td>
        <td class="small muted">${esc(a.origen || '—')}
          ${a.fecha_referencia ? `<div class="small">ref. ${esc(a.fecha_referencia)}</div>` : ''}</td>
        <td class="small mono muted">${esc(a.valor_crudo || '—')}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

/* ── Alta ───────────────────────────────────────────────────────── */

/* ── R3.13 · Cargar panelistas sin panel ────────────────────────── */

/* Incorporar individuos con sus respuestas y hacerlos miembros de un panel
   eran, hasta acá, la misma operación: la única forma de cargar gente con
   respuestas era desde una encuesta, y toda encuesta tiene panel. Este flujo
   las separa. Sirve para bases que llegan de afuera —un ómnibus, un estudio
   de terceros, una base histórica— cuya gente no es panelista: no fue
   reclutada, no se la va a convocar, y meterla en un panel distorsionaría su
   composición, su brecha y su muestreo.

   Lo único propio de este paso es el nombre de la carga: es lo que después
   dice de dónde salieron esos datos. El resto del flujo es la misma pantalla
   de ingesta de siempre. */
function abrirCarga() {
  const caja = modal({
    titulo: 'Cargar panelistas',
    ancho: '600px',
    cuerpo: `
      <div id="carga-alerta"></div>
      <div class="aviso destacado">
        <h4>Esta gente no queda en ningún panel</h4>
        <p>Los individuos de esta carga se incorporan con sus respuestas y sus
        demográficos, pero <strong>no se asocian a ningún panel</strong>: no se
        los puede convocar y no afectan los indicadores de ninguno.</p>
        <p>Después podés sumarlos a un panel desde el resultado de una
        consulta, sin volver a cargar los datos.</p>
      </div>

      <!-- R-ORG.4 / R-AU.3 — los datos del estudio, con el mismo formulario
           que «Nueva encuesta» (estudio.js): si se suma un dato al estudio,
           aparece en los dos lados. Se guardan en la encuesta de la carga y
           no en cada persona: corregirlos se ve en todas las fichas. El
           nombre de la carga es también el de su estudio. -->
      <div style="margin-top:1.25rem">${estudio.campos({}, {
        etiquetaNombre: 'Nombre de la carga', ejemploNombre: 'Ómnibus agosto 2026' })}</div>
      ${camposDeOrigen()}`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Continuar', clase: 'btn-orange', onClick: seguirConLaCarga },
    ],
  });
  activarCamposDeOrigen(caja);
  caja.estudio = estudio.activar(caja);
  return caja;
}

async function seguirConLaCarga(caja) {
  const datos = { ...leerFormulario(caja), ...caja.estudio.valor() };
  const alerta$ = $('#carga-alerta', caja);
  alerta$.innerHTML = '';
  if (!(datos.nombre || '').trim()) {
    alerta$.innerHTML = alerta('Poné un nombre para la carga: es lo que después '
      + 'identifica de dónde salieron estos datos.');
    return;
  }
  try {
    const carga = await api.cargas.crear(datos.nombre.trim(), datos.descripcion, {
      fechaEstudio: datos.fecha_campo, publicoObjetivo: datos.publico_objetivo,
      tipoDatosOrigen: datos.tipo_datos_origen,
      tipoDatosOrigenOtro: datos.tipo_datos_origen_otro,
      modoRelevamiento: datos.modo_relevamiento,
      modoRelevamientoOtro: datos.modo_relevamiento_otro,
      clientes: datos.clientes, urlAlchemer: datos.url_alchemer,
      alchemerId: datos.alchemer_id, alchemerEnlaceId: datos.alchemer_enlace_id,
    });
    cerrarModal();
    // La pantalla de ingesta vive en Encuestas y es la misma para los dos
    // destinos; se importa acá para no arrastrar ese módulo en cada carga de
    // la pantalla de panelistas.
    const { abrirCargaDePanelistas } = await import('./encuestas.js');
    abrirCargaDePanelistas(carga, cargarTabla, contexto.actor);
  } catch (error) {
    alerta$.innerHTML = alerta(error.message);
  }
}


/* boveda/0026 — tipo de datos de origen y modo de relevamiento. Vocabulario
   cerrado; «Otro» abre un campo para especificar, y el servidor lo exige. Se
   guardan en la carga y cada panelista que viene de ella los ve por el
   vínculo, igual que la fecha y el público objetivo. */
const CLASIFICACIONES_DE_CARGA = [
  ['tipo_datos_origen', 'Tipo de datos de origen', 'Encuesta de un cliente, base de terceros…'],
  ['modo_relevamiento', 'Modo de relevamiento', 'Mail, papel autoadministrado…'],
];

function camposDeOrigen(carga = {}) {
  return CLASIFICACIONES_DE_CARGA.map(([campo, etiqueta, ejemplo]) => {
    const elegido = carga[campo] || '';
    return `<div class="form-row">
      <div class="form-group">
        <label>${esc(etiqueta)}</label>
        <select class="fselect" name="${campo}" data-clasificacion="${campo}">
          <option value="">— Elegir —</option>
          ${(opcionesDeCarga[campo] || []).map((o) =>
            `<option value="${esc(o.clave)}" ${o.clave === elegido ? 'selected' : ''}>${esc(o.etiqueta)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group" data-otro="${campo}" style="${elegido === 'otro' ? '' : 'display:none'}">
        <label>Especificar</label>
        <input type="text" name="${campo}_otro" placeholder="${esc(ejemplo)}"
               value="${esc(carga[`${campo}_otro`] || '')}" />
      </div>
    </div>`;
  }).join('');
}

/* R-CLI.1 — para quién se hizo el estudio. Varios por carga; confidencial:
   no llega al portal ni a las exportaciones. */
function campoDeClientes() {
  return `<div class="form-group">
    <label>Clientes</label>
    <div data-clientes></div>
    <div class="field-hint">Para quién se hizo el estudio. Confidencial: el
      panelista no lo ve y no sale en las exportaciones.</div>
  </div>`;
}

/* Muestra «Especificar» solo con «Otro». Lo escrito queda en el campo
   aunque se oculte: el servidor lo descarta si el valor no es «Otro». */
function activarCamposDeOrigen(caja) {
  $$('[data-clasificacion]', caja).forEach((select) => {
    select.onchange = () => {
      const otro = $(`[data-otro="${select.dataset.clasificacion}"]`, caja);
      otro.style.display = select.value === 'otro' ? '' : 'none';
      if (select.value === 'otro') $('input', otro).focus();
    };
  });
}

/* R-ORG.4 — corregir los datos del estudio de una carga. Es una fila: la
   ficha de cada persona que viene de ahí lo muestra por el vínculo, así que
   no hay que tocar a nadie. */
function abrirDatosDelEstudio(carga) {
  const caja = modal({
    titulo: 'Datos del estudio',
    ancho: '560px',
    cuerpo: `
      <div id="estudio-alerta"></div>
      <p class="small muted">${esc(carga.personas ?? 0)} persona(s) vinculadas:
        ${esc(carga.personas_creadas ?? 0)} creadas y
        ${esc(carga.personas_reutilizadas ?? 0)} reutilizadas en esta carga.
        Lo que corrijas acá se ve en todas sus fichas.</p>
      <div class="form-group"><label>Nombre del estudio</label>
        <input type="text" name="nombre" value="${esc(carga.nombre || '')}" /></div>
      <div class="form-row">
        <div class="form-group"><label>Fecha del estudio</label>
          <input type="date" name="fecha_estudio" value="${esc(carga.fecha_estudio || '')}" /></div>
        <div class="form-group"><label>Público objetivo</label>
          <input type="text" name="publico_objetivo"
                 value="${esc(carga.publico_objetivo || '')}" /></div>
      </div>
      ${camposDeOrigen(carga)}
      ${campoDeClientes()}
      <div class="form-group"><label>Descripción</label>
        <textarea class="finput" name="descripcion">${esc(carga.descripcion || '')}</textarea></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar', clase: 'btn-orange', onClick: async (caja) => {
        const datos = leerFormulario(caja);
        const cambios = {
          nombre: datos.nombre, descripcion: datos.descripcion,
          fecha_estudio: datos.fecha_estudio || null,
          publico_objetivo: datos.publico_objetivo,
        };
        // Una carga anterior a la 0026 puede seguir sin tipo ni modo: sin
        // elegir, no se mandan (el servidor no admite vaciarlos).
        CLASIFICACIONES_DE_CARGA.forEach(([campo]) => {
          if (datos[campo]) {
            cambios[campo] = datos[campo];
            cambios[`${campo}_otro`] = datos[`${campo}_otro`];
          }
        });
        cambios.clientes = editor.valor();
        try {
          const nueva = await api.cargas.editar(carga.id, cambios);
          cargasConocidas = cargasConocidas.map((c) => (c.id === nueva.id ? { ...c, ...nueva } : c));
          cerrarModal();
          toast('Datos del estudio actualizados. Se ven en todas sus fichas.', 'ok');
          contexto.irA('panelistas');
        } catch (error) {
          $('#estudio-alerta', caja).innerHTML = alerta(error.message);
        }
      } },
    ],
  });
  activarCamposDeOrigen(caja);
  const editor = editorDeClientes($('[data-clientes]', caja), { iniciales: carga.clientes || [] });
}

function abrirAlta(paneles) {
  const caja = modal({
    titulo: 'Enrolar panelista',
    ancho: '620px',
    cuerpo: `
      <div id="alta-alerta"></div>
      <div class="form-row">
        <div class="form-group"><label>Nombre completo</label>
          <input type="text" name="nombre" placeholder="Ana Pérez Bentancor" /></div>
        <div class="form-group"><label>Documento</label>
          <input type="text" name="documento" placeholder="4.123.456-7" />
          <div class="field-hint">Clave principal de deduplicación.</div></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Email</label>
          <input type="text" name="email" placeholder="ana@correo.uy" />
          <div class="field-hint">Segunda clave de deduplicación.</div></div>
        <div class="form-group"><label>Celular</label>
          <input type="text" name="celular" placeholder="099 123 456" /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Sexo</label>
          <select class="fselect" name="sexo">${opcionesDe('sexo')}</select></div>
        <div class="form-group"><label>Fecha de nacimiento</label>
          <input type="date" name="fecha_nacimiento" />
          <div class="field-hint">De acá sale el tramo etario. No sale de la bóveda.</div></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Localidad</label>
          <select class="fselect" name="localidad">${opcionesDe('localidad')}</select>
          ${faltaEnElCatalogo('localidad')}</div>
        <div class="form-group"><label>Sumar al panel</label>
          <select class="fselect" name="panel_id">
            <option value="">No sumar a ningún panel todavía</option>
            ${paneles.filter((p) => p.estado === 'activo')
              .map((p) => `<option value="${p.id}">${esc(p.nombre)}</option>`).join('')}
          </select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Origen</label>
          <input type="text" name="origen" placeholder="dooblo / alchemer" />
          <div class="field-hint">Plataforma de la que viene el alta.</div></div>
        <div class="form-group"><label>Id en el origen</label>
          <input type="text" name="id_en_origen" placeholder="R-0042" />
          <div class="field-hint">Con esto se enganchan después sus respuestas.</div></div>
      </div>
      <div class="form-group"><label>Observaciones</label>
        <textarea class="finput" name="observaciones" placeholder="Texto libre; puede contener dato sensible."></textarea></div>

      <!-- R4.4 — por dónde acepta que la contacten. Es un eje distinto del
           consentimiento de abajo: ese dice si se la puede contactar, este
           dice por dónde. Para enviar por un canal hacen falta los dos. -->
      <div class="form-group">
        <label>Canales de contacto aceptados</label>
        <div class="finalidades">
          ${CANALES.map(([clave, titulo, detalle]) => `
          <label class="finalidad">
            <input type="checkbox" name="canales" data-lista="1" value="${clave}" />
            <span>
              <span class="f-titulo">${esc(titulo)}</span>
              <span class="f-desc">${esc(detalle)}</span>
            </span>
          </label>`).join('')}
        </div>
        <div class="field-hint">WhatsApp necesita un celular en formato
          internacional válido: sin él, la preferencia no se puede activar.</div>
      </div>

      <div class="form-group">
        <label>Consentimiento</label>
        <div class="finalidades">
          <label class="finalidad">
            <input type="checkbox" name="finalidades" data-lista="1" value="contacto_participacion" checked />
            <span>
              <span class="f-titulo">Contacto y participación</span>
              <span class="f-desc">Habilita convocarla a encuestas y entrar en el muestreo.</span>
            </span>
          </label>
          <label class="finalidad">
            <input type="checkbox" name="finalidades" data-lista="1" value="uso_semantico" />
            <span>
              <span class="f-titulo">Uso semántico entre estudios</span>
              <span class="f-desc">Finalidad distinta y separada: habilita ingestar sus respuestas
              al store de embeddings para consultarlas entre estudios.</span>
            </span>
          </label>
        </div>
        <div class="field-hint">Sin al menos una finalidad, el alta se rechaza.</div>
        ${['contacto_participacion', 'uso_semantico'].map((f) =>
          consentimiento.hayVersiones(f)
            ? consentimiento.selector(f, {
                id: `version-${f}`,
                etiqueta: `Texto consentido · ${f === 'uso_semantico'
                  ? 'uso semántico' : 'contacto y participación'}`,
              })
            : '').join('')}
      </div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Enrolar', clase: 'btn-orange', onClick: (c) => guardarAlta(c, paneles) },
    ],
  });
  // R7.1 — «ver texto» al lado de cada versión: lo que la persona aceptó es
  // el texto, no el código.
  consentimiento.activarVerTexto(caja);
  return caja;
}

async function guardarAlta(caja, paneles) {
  const datos = leerFormulario(caja);
  const finalidades = datos.finalidades || [];
  const alerta$ = $('#alta-alerta', caja);
  alerta$.innerHTML = '';

  if (!finalidades.length) {
    alerta$.innerHTML = alerta('Marcá al menos una finalidad de consentimiento.');
    return;
  }
  if (!datos.documento && !datos.email && !datos.nombre) {
    alerta$.innerHTML = alerta('Hace falta documento, email o nombre para identificar a la persona.');
    return;
  }

  // Sin texto publicado la base rechaza el otorgamiento, y con razón. Se
  // dice acá, con el nombre de la finalidad, en vez de dejar que vuelva un
  // error de base que no explica qué hacer.
  const sinTexto = finalidades.filter((f) => !VERSION(f, caja));
  if (sinTexto.length) {
    toast(`No hay texto de consentimiento publicado para ${sinTexto.join(', ')}. `
          + 'Se publica en Inscripciones → Textos de consentimiento.', 'error');
    return;
  }

  const cuerpo = {
    persona: {
      documento: datos.documento, nombre: datos.nombre, sexo: datos.sexo,
      fecha_nacimiento: datos.fecha_nacimiento, localidad: datos.localidad,
      email: datos.email, celular: datos.celular, observaciones: datos.observaciones,
    },
    consentimientos: finalidades.map((finalidad) => ({
      finalidad, version_texto: VERSION(finalidad, caja),
    })),
    origen: datos.origen, id_en_origen: datos.id_en_origen,
    panel_id: datos.panel_id ? Number(datos.panel_id) : null,
    // R4.4 — los canales aceptados, con el texto con que se aceptaron.
    canales: datos.canales || [],
    version_texto_canales: VERSION('contacto_participacion', caja),
  };

  try {
    const resultado = await api.panelistas.alta(cuerpo);
    cerrarModal();
    if (resultado.estado === 'revision') {
      avisarRevision(resultado);
    } else if (resultado.estado === 'reutilizada') {
      // Por cuál clave la reconoció el dedup (D64: el celular es la tercera).
      const clave = { documento: 'documento', email: 'correo', celular: 'celular',
                      alias_origen: 'id de la plataforma de origen' }[resultado.motivo_dedup]
        || resultado.motivo_dedup;
      toast(`Ya estaba enrolada (coincide por ${clave}): se reutilizó su identificador.`, 'ok');
    } else {
      toast('Panelista enrolado.', 'ok');
    }
    // Un canal que no se pudo activar no voltea el alta, pero tampoco se
    // calla: lo más común es WhatsApp sin un celular válido.
    (resultado.canales?.rechazadas || []).forEach((r) => toast(
      `No se pudo activar ${ETIQUETA_CANAL[r.canal] || r.canal}: ${r.motivo}`,
      'err'));
    await cargarTabla();
  } catch (error) {
    alerta$.innerHTML = alerta(error.message);
  }
}

/* El dedup ambiguo no se resuelve solo: se avisa y se manda a revisión. */
function avisarRevision(resultado) {
  modal({
    titulo: 'El alta quedó en revisión',
    cuerpo: `
      <div class="aviso">
        <h4>Coincidencia ambigua</h4>
        <p>Los datos coinciden por <strong>nombre y fecha de nacimiento</strong> con alguien
        que ya está enrolado, pero el alta no trae documento ni email, que son las claves
        fuertes. El sistema no fusiona por parecido: homónimos con la misma fecha existen.</p>
        <p>El alta quedó pendiente en <strong>Revisión de altas</strong> para que una persona
        decida si es la misma o es otra. Todavía no se creó ninguna persona.</p>
      </div>
      <div style="margin-top:1rem">
        <label>Candidatos</label>
        ${resultado.candidatos.map((c) => `
          <div class="pick">
            <div class="pick-avatar">${esc((c.nombre || '?').slice(0, 2).toUpperCase())}</div>
            <div><div class="pick-name">${esc(c.nombre)}</div>
            <div class="pick-email">${esc(c.localidad || '—')}</div></div>
          </div>`).join('')}
      </div>`,
    acciones: [
      { texto: 'Entendido', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Ir a revisión', clase: 'btn-orange', onClick: () => {
          cerrarModal(); contexto.irA('revisiones');
        } },
    ],
  });
}

/* ── Ficha ──────────────────────────────────────────────────────── */

/* R-TEM.6 — las temáticas de la persona: una por carga en la que respondió
   al menos una de sus preguntas. No son las de la carga: haber estado en un
   estudio que cubría un tema no alcanza. Las especiales llegan solo si el
   rol puede verlas; si no, se dice cuántas quedaron fuera. */
function pintarTematicas(tematicas) {
  const items = tematicas?.items || [];
  const ocultas = tematicas?.especiales_ocultas || 0;
  const nota = ocultas ? `<p class="small muted" style="padding:0.6rem 1.5rem">
    ${ocultas} temática(s) de categoría especial no se muestran con tu rol.</p>` : '';
  if (!items.length) {
    return `<p class="small muted" style="padding:1rem 1.5rem">No respondió preguntas
      asociadas a ninguna temática. Las temáticas se calculan por carga: las de las
      cargas sin temáticas, o anteriores a ellas, no figuran.</p>${nota}`;
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th>Temática</th><th>Carga</th><th class="num">Preguntas respondidas</th></tr></thead>
    <tbody>${items.map((t) => `<tr>
      <td><span class="chip chip-tematica">${esc(t.nombre)}${t.es_especial
        ? ' <span class="chip-marca especial">especial</span>' : ''}</span></td>
      <td class="small">${esc(t.carga)}${t.fecha_estudio
        ? ` · ${esc(fechaCorta(t.fecha_estudio))}` : ''}</td>
      <td class="num">${t.preguntas_respondidas}</td>
    </tr>`).join('')}</tbody></table></div>${nota}`;
}

async function renderFicha(main, idPersona) {
  main.innerHTML = cargando();
  const ficha = await api.panelistas.ficha(idPersona);
  const p = ficha.persona;

  const dato = (etiqueta, valor) =>
    `<dt>${esc(etiqueta)}</dt><dd class="${valor ? '' : 'vacio'}">${esc(valor || '—')}</dd>`;

  main.innerHTML = encabezado(p.nombre || 'Panelista', '', 'Ficha de la bóveda de identidad.')
    // R-LN.1 — el estado en la lista negra y, para quien gestiona, la acción.
    + listaNegra.bloqueDeFicha({
      idPersona, nombre: p.nombre, entrada: ficha.lista_negra, actor: contexto.actor,
      alCambiar: () => main.isConnected && renderFicha(main, idPersona),
    }) + `
    <div class="grid-2">
      <div class="stack">
        <div class="card">
          <div class="card-header"><span class="card-header-title">Datos de la persona</span></div>
          <div class="card-body">
            <dl class="kv">
              ${dato('Documento', p.documento)}
              ${dato('Email', p.email)}
              ${dato('Celular', p.celular)}
              ${dato('Fecha de nacimiento', p.fecha_nacimiento ? fechaCorta(p.fecha_nacimiento) : null)}
              ${dato('Observaciones', p.observaciones)}
              <dt>Identificador</dt>
              <dd>${token(ficha.id_persona, ficha.id_persona.slice(0, 13))}
                <div class="field-hint">Token opaco. Es lo único que viaja al store de embeddings.</div></dd>
              <dt>Id en el origen</dt>
              <dd class="${(ficha.alias || []).length ? '' : 'vacio'}">
                ${(ficha.alias || []).length
                  ? `<div class="alias-lista">${ficha.alias.map((a) => `
                      <span class="alias"><b>${esc(a.origen)}</b>
                      <code>${esc(a.id_en_origen)}</code></span>`).join('')}</div>
                     <div class="field-hint">Con esto se enganchan sus respuestas al ingestar.
                       <a id="alias-editar">Gestionar</a></div>`
                  : `—<div class="field-hint">Sin id de plataforma de campo: sus respuestas
                     no se van a poder enganchar automáticamente al ingestar.
                     <a id="alias-editar">Agregar uno</a></div>`}
              </dd>
              ${dato('Enrolado', fechaHora(ficha.creado_en))}
            </dl>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Canales de contacto</span>
            <span class="small muted">por dónde acepta que la contactemos</span>
          </div>
          <div class="card-body tight">${pintarCanales(ficha)}</div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Atributos demográficos</span>
            <span class="small muted">con los que se filtra y se fijan cuotas</span>
          </div>
          <div class="card-body tight">
            ${pintarAtributos(ficha)}
          </div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-header-title">Consentimiento</span>
            <button class="btn btn-outline btn-sm" id="otorgar">Otorgar finalidad</button></div>
          <div class="card-body tight">
            ${ficha.consentimientos.length ? `<div class="table-wrap"><table>
              <thead><tr><th>Finalidad</th><th>Estado</th><th>Versión</th><th>Otorgado</th><th>Retirado</th></tr></thead>
              <tbody>${ficha.consentimientos.map((c) => `
                <tr>
                  <td class="td-strong">${esc(c.finalidad)}</td>
                  <td>${estado(c.estado)}</td>
                  <td class="mono small">${esc(c.version_texto)}</td>
                  <td class="small">${fechaCorta(c.otorgado_en)}</td>
                  <td class="small">${c.retirado_en ? fechaCorta(c.retirado_en) : '—'}</td>
                </tr>`).join('')}</tbody></table></div>`
              : vacio('Sin consentimientos registrados.', '📄')}
          </div>
        </div>
      </div>

      <div class="stack">
        <div class="stat-grid" style="margin-bottom:0">
          <div class="stat s-total"><div class="stat-num">${ficha.participacion.convocatorias}</div>
            <div class="stat-label">Convocatorias</div></div>
          <div class="stat s-ok"><div class="stat-num">${ficha.participacion.respondidas}</div>
            <div class="stat-label">Respondidas</div></div>
          <div class="stat s-warn"><div class="stat-num" style="font-size:1rem;padding-top:0.5rem">
            ${esc(hace(ficha.participacion.ultimo_contacto))}</div>
            <div class="stat-label">Último contacto</div></div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-header-title">Paneles</span></div>
          <div class="card-body tight">
            ${ficha.paneles.length ? `<div class="table-wrap"><table>
              <thead><tr><th>Panel</th><th>Estado</th><th>Alta</th></tr></thead>
              <tbody>${ficha.paneles.map((panel) => `
                <tr><td class="td-strong">${esc(panel.nombre)}</td>
                  <td>${estado(panel.estado)}</td>
                  <td class="small">${fechaCorta(panel.fecha_alta)}</td></tr>`).join('')}
              </tbody></table></div>`
              : vacio('No pertenece a ningún panel.', '📋')}
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Cargas</span>
            <span class="small muted">en cuáles aparece, y por dónde entró</span>
          </div>
          <div class="card-body tight" id="ficha-cargas">${pintarCargas(ficha.cargas)}</div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Temáticas con información</span>
            <span class="small muted">sobre qué respondió, y en qué carga</span>
          </div>
          <div class="card-body tight">${pintarTematicas(ficha.tematicas)}</div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Respuestas procesadas</span>
            <span class="small muted">lo que quedó en el store semántico</span>
          </div>
          <div class="card-body" id="respuestas-procesadas">${cargando('8vh')}</div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Acceso al portal</span>
            <span class="small muted">R6.1.a</span>
          </div>
          <div class="card-body">
            <p class="small muted" style="margin-bottom:1rem">
              El panelista entra a <span class="mono">/portal</span> con su
              correo y una contraseña que elige él. <strong>Nadie de Equipos
              la ve ni la define:</strong> lo único que se puede hacer desde
              acá es mandarle el enlace para que la cree o la cambie, y queda
              registrado quién lo pidió.
            </p>
            <div class="toolbar">
              <button class="btn btn-outline btn-sm" id="mandar-acceso">
                Mandarle el enlace</button>
            </div>
            <div id="historial-acceso" class="small muted"
                 style="margin-top:0.75rem"></div>
          </div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-header-title">Derechos del titular</span></div>
          <div class="card-body">
            <p class="small muted" style="margin-bottom:1rem">
              El retiro de consentimiento dispara el borrado en cascada. Es irreversible.
            </p>
            <div class="toolbar">
              <button class="btn btn-outline btn-del btn-sm" data-retiro="uso_semantico">Retirar uso semántico</button>
              <button class="btn btn-outline btn-del btn-sm" data-retiro="contacto_participacion">Retirar contacto</button>
              <button class="btn btn-danger btn-sm" data-retiro="todas">Baja total</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;

  $('#ph-acciones').innerHTML = `
    <button class="btn btn-outline" id="volver">‹ Volver al listado</button>
    <button class="btn btn-orange" id="editar">Editar datos</button>`;
  $('#volver').onclick = () => contexto.irA('panelistas');
  $('#editar').onclick = () => abrirEdicion(ficha);
  activarTokens(main);
  // R-CAR.4 — cada carga lleva a su detalle.
  $$('[data-ir-carga]', main).forEach((enlace) => {
    enlace.onclick = (e) => {
      e.preventDefault();
      contexto.irA('cargas', { cargaId: Number(enlace.dataset.irCarga) });
    };
  });

  $('#otorgar').onclick = () => abrirOtorgar(idPersona);
  $('#alias-editar').onclick = (e) => { e.preventDefault(); abrirAlias(ficha); };
  // R4.4 — registrar o revocar un canal desde la ficha.
  $$('[data-canal]', main).forEach((boton) => {
    boton.onclick = () => cambiarCanal(
      ficha.id_persona, boton.dataset.canal, boton.dataset.activar === '1');
  });
  $$('[data-retiro]', main).forEach((boton) => {
    boton.onclick = () => retirar(idPersona, boton.dataset.retiro, p.nombre);
  });
  $('#mandar-acceso').onclick = () => mandarAccesoAlPortal(idPersona, p.email);
  pintarAccesosAlPortal(idPersona);
  pintarRespuestas(idPersona);
}

/* R7.6 — qué respondió esta persona, de qué estudio y cuándo. La misma
   sección que la ficha emergente de Consultas (`respuestas.js`): de entrada
   solo el conteo por estudio, y la tabla a pedido, porque ver el contenido
   queda registrado y abrir la ficha para editar un correo no tiene por qué
   dejar dicho que alguien leyó sus opiniones. */
async function pintarRespuestas(idPersona) {
  const caja = $('#respuestas-procesadas');
  if (!caja) return;
  const estudios = await respuestas.estudiosDe(idPersona);
  caja.innerHTML = respuestas.seccionHtml(estudios, { prefijo: 'pan-resp' });
  respuestas.activar(caja, idPersona, estudios, { prefijo: 'pan-resp' });
}


/* R6.1.a — el rastro de los enlaces emitidos.
   Se muestra porque es la mitad útil de la auditoría: sin verlo, quien
   atiende a una persona que «no puede entrar» no sabe si el enlace salió,
   si ya lo usó o si venció, y vuelve a mandar otro a ciegas. */
async function pintarAccesosAlPortal(idPersona) {
  const caja = $('#historial-acceso');
  if (!caja) return;
  try {
    const { items } = await api.panelistas.accesosAlPortal(idPersona);
    if (!items.length) {
      caja.textContent = 'Todavía no se le mandó ningún enlace.';
      return;
    }
    caja.innerHTML = items.slice(0, 5).map((e) => `
      <div>${fechaHora(e.creado_en)} · ${esc(e.motivo_etiqueta)}
        · pedido por ${esc(e.pedido_por)}
        · ${e.usado_en ? `usado el ${fechaCorta(e.usado_en)}`
            : (e.sigue_sirviendo ? 'sin usar, todavía sirve' : 'sin usar, vencido')}
      </div>`).join('');
  } catch (error) {
    caja.textContent = error.message;
  }
}

async function mandarAccesoAlPortal(idPersona, email) {
  modal({
    titulo: 'Mandarle el enlace del portal',
    cuerpo: `
      <p>Le va a llegar a <strong>${esc(email || 'su correo registrado')}</strong>
         un enlace para que cree su contraseña del portal.</p>
      <p class="small muted">El enlace vence a las 24 horas y sirve una sola
         vez. Vos no vas a ver la contraseña: la elige la persona. Esta
         emisión queda registrada con tu nombre.</p>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      {
        texto: 'Mandar el enlace',
        clase: 'btn-orange',
        onClick: async () => {
          try {
            const salida = await api.panelistas.emitirAccesoAlPortal(idPersona);
            cerrarModal();
            toast(salida.mensaje, 'ok');
            if (salida.enlace_sin_enviar) {
              // Modo desarrollo **explícito** (ENVIO_MODO_DESARROLLO), que el
              // servidor ignora en el entorno desplegado: sin proveedor el
              // enlace vuelve en la respuesta. Es la app interna, no el sitio
              // público, y aun así se dice que así no prueba nada (R-MAIL.2).
              toast(`Modo desarrollo, sin proveedor de envío. Enlace: ${salida.enlace_sin_enviar}`,
                    'error');
            }
            pintarAccesosAlPortal(idPersona);
          } catch (error) { toast(error.message, 'error'); }
        },
      },
    ],
  });
}

async function abrirOtorgar(idPersona) {
  await cargarTextosActivos();
  // Solo las finalidades que esta aplicación sabe tratar y que tienen un
  // texto publicado y activo: la base rechaza otorgar sin él.
  const propias = ['contacto_participacion', 'uso_semantico'];
  const disponibles = propias.filter((f) => consentimiento.hayVersiones(f));
  if (!disponibles.length) {
    toast('No hay ningún texto de consentimiento publicado y activo. Se '
          + 'publica en Inscripciones → Textos de consentimiento.', 'err');
    return;
  }
  const caja = modal({
    titulo: 'Otorgar consentimiento',
    ancho: '620px',
    cuerpo: `
      <div class="form-group"><label>Finalidad</label>
        <select class="fselect" name="finalidad" id="otorgar-finalidad">
          ${disponibles.map((f) =>
            `<option value="${esc(f)}">${esc(f)}</option>`).join('')}
        </select>
        <div class="field-hint">Solo las que tienen un texto publicado: la
        base rechaza otorgar una finalidad sin texto activo, porque un
        consentimiento sin texto recuperable no es demostrable.
        ${propias.filter((f) => !disponibles.includes(f)).map((f) =>
          `<br>«${esc(f)}» no aparece porque no tiene ninguna versión activa:
           se publica en Inscripciones → Textos de consentimiento.`).join('')}
        </div></div>
      <div id="otorgar-version"></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Otorgar', clase: 'btn-orange', onClick: async (c) => {
          const finalidad = $('#otorgar-finalidad', c).value;
          const version = VERSION(finalidad, c);
          if (!version) { toast('Elegí la versión del texto.', 'err'); return; }
          try {
            await api.consentimientos.otorgar(idPersona, finalidad, version);
            cerrarModal();
            toast('Consentimiento registrado.', 'ok');
            contexto.irA('panelistas', { idPersona });
          } catch (error) { toast(error.message, 'err'); }
        } },
    ],
  });
  // R7.1 — la versión se elige del desplegable de esa finalidad, con el
  // texto a la vista. Cambia con la finalidad: una versión de
  // `contacto_participacion` no es elegible para `uso_semantico`.
  const pintarVersion = () => {
    const finalidad = $('#otorgar-finalidad', caja).value;
    $('#otorgar-version', caja).innerHTML = consentimiento.selector(finalidad, {
      id: `otorgar-version-${finalidad}`,
      etiqueta: 'Versión del texto consentido',
    });
    consentimiento.activarVerTexto(caja);
  };
  $('#otorgar-finalidad', caja).onchange = pintarVersion;
  pintarVersion();
}

/* ── Edición ─────────────────────────────────────────────────────── */

/* `documento` y `email` se pueden completar cuando están vacíos, pero no
   cambiar ni borrar una vez cargados: son las claves con las que el dedup
   reconoce a la persona. El campo se habilita o no según eso, y el aviso
   explica cuál de los dos casos aplica. */
function abrirEdicion(ficha) {
  const p = ficha.persona;
  const v = (valor) => esc(valor ?? '');
  const cargado = (campo) => !!p[campo];
  const falta = !cargado('documento') || !cargado('email');

  const claveDeDedup = (campo, etiqueta, marcador) => `
    <div class="form-group">
      <label>${etiqueta}</label>
      <input type="text" name="${campo}" value="${v(p[campo])}"
             placeholder="${marcador}" ${cargado(campo) ? 'disabled' : ''} />
      <div class="field-hint">${cargado(campo)
        ? 'Ya cargado: no se puede cambiar.'
        : '<strong>Se puede completar.</strong> Después ya no se cambia.'}</div>
    </div>`;

  modal({
    titulo: `Editar — ${p.nombre || 'panelista'}`,
    ancho: '620px',
    cuerpo: `
      <div id="edit-alerta"></div>

      <div class="form-row">
        <div class="form-group"><label>Nombre completo</label>
          <input type="text" name="nombre" value="${v(p.nombre)}" /></div>
        <div class="form-group"><label>Celular</label>
          <input type="text" name="celular" value="${v(p.celular)}" /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Sexo</label>
          <select class="fselect" name="sexo">${opcionesDe('sexo', p.sexo || '')}</select></div>
        <div class="form-group"><label>Fecha de nacimiento</label>
          <input type="date" name="fecha_nacimiento" value="${v(p.fecha_nacimiento)}" /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Localidad</label>
          <select class="fselect" name="localidad">${opcionesDe('localidad', p.localidad || '')}</select>
          ${faltaEnElCatalogo('localidad')}</div>
        <div class="form-group"><label>Otros datos de contacto</label>
          <input type="text" name="contacto" value="${v(p.contacto)}" /></div>
      </div>
      <div class="form-group"><label>Observaciones</label>
        <textarea class="finput" name="observaciones">${v(p.observaciones)}</textarea></div>

      <div class="form-row">
        ${claveDeDedup('documento', 'Documento', '4.123.456-7')}
        ${claveDeDedup('email', 'Email', 'nombre@correo.uy')}
      </div>
      <div class="aviso ${falta ? 'info' : ''}" style="margin-top:0">
        <div class="t">Documento y email: se completan, no se cambian</div>
        <p>Son las dos claves con las que el sistema reconoce si alguien ya está
        enrolado. ${falta
          ? `Los que están vacíos se pueden <strong>completar</strong>, y conviene
             hacerlo: sin ellos esta persona va a seguir apareciendo como
             coincidencia ambigua cada vez que se enrole a alguien parecido.`
          : `Los dos están cargados, así que quedan bloqueados.`}</p>
        <p>Una vez cargados no se cambian: eso no corregiría un dato, cambiaría
        la identidad con la que se reconoce a la persona. Si alguno está mal,
        avisale a quien administra el sistema.</p>
      </div>

      <div class="field-hint" style="margin-top:1rem">
        Un campo que dejes vacío borra ese dato, salvo el documento y el email.
      </div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar', clase: 'btn-orange', onClick: (caja) => guardarEdicion(caja, ficha) },
    ],
  });
}

async function guardarEdicion(caja, ficha) {
  const datos = leerFormulario(caja);
  const alerta$ = $('#edit-alerta', caja);
  alerta$.innerHTML = '';

  // Solo se manda lo que cambió: el backend distingue "no vino" de "vino
  // vacío", y vacío borra.
  const cambios = {};
  Object.entries(datos).forEach(([campo, valor]) => {
    const antes = ficha.persona[campo] ?? null;
    if ((valor ?? null) !== antes) cambios[campo] = valor;
  });

  if (!Object.keys(cambios).length) {
    cerrarModal();
    toast('No cambiaste nada.', '');
    return;
  }

  try {
    const resultado = await api.panelistas.editar(ficha.id_persona, cambios);
    cerrarModal();
    toast(`Guardado: ${resultado.campos_modificados.join(', ')}.`, 'ok');
    contexto.irA('panelistas', { idPersona: ficha.id_persona });
  } catch (error) {
    alerta$.innerHTML = alerta(error.message);
  }
}

/* ── Alias de origen ─────────────────────────────────────────────── */

function abrirAlias(ficha) {
  modal({
    titulo: 'Ids de plataforma de campo',
    cuerpo: `
      <div id="alias-alerta"></div>
      <p class="small muted">Así nombró a esta persona cada plataforma. Es lo que
      engancha sus respuestas con ella al ingestar una encuesta.</p>

      ${(ficha.alias || []).length ? `<div class="pick-list" style="margin:1rem 0">
        ${ficha.alias.map((a) => `
          <div class="pick">
            <div style="flex:1">
              <div class="pick-name">${esc(a.origen)}</div>
              <div class="pick-email mono">${esc(a.id_en_origen)}</div>
            </div>
            <button class="btn btn-outline btn-del btn-sm"
                    data-quitar-origen="${esc(a.origen)}"
                    data-quitar-id="${esc(a.id_en_origen)}">Quitar</button>
          </div>`).join('')}
      </div>` : `<div class="empty-state" style="padding:1.2rem">Todavía no tiene ninguno.</div>`}

      <div class="form-row" style="margin-top:1rem">
        <div class="form-group" style="margin-bottom:0"><label>Origen</label>
          <input type="text" name="origen" placeholder="dooblo" /></div>
        <div class="form-group" style="margin-bottom:0"><label>Id en el origen</label>
          <input type="text" name="id_en_origen" placeholder="R-0042" /></div>
      </div>`,
    acciones: [
      { texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Agregar', clase: 'btn-orange', onClick: (caja) => agregarAlias(caja, ficha) },
    ],
  });

  $$('[data-quitar-origen]').forEach((boton) => {
    boton.onclick = async () => {
      try {
        await api.panelistas.quitarAlias(
          ficha.id_persona, boton.dataset.quitarOrigen, boton.dataset.quitarId);
        cerrarModal();
        toast('Id quitado.', 'ok');
        contexto.irA('panelistas', { idPersona: ficha.id_persona });
      } catch (error) { toast(error.message, 'err'); }
    };
  });
}

async function agregarAlias(caja, ficha) {
  const datos = leerFormulario(caja);
  const alerta$ = $('#alias-alerta', caja);
  alerta$.innerHTML = '';
  if (!datos.origen || !datos.id_en_origen) {
    alerta$.innerHTML = alerta('Hacen falta el origen y el id.');
    return;
  }
  try {
    await api.panelistas.agregarAlias(ficha.id_persona, datos.origen, datos.id_en_origen);
    cerrarModal();
    toast('Id agregado.', 'ok');
    contexto.irA('panelistas', { idPersona: ficha.id_persona });
  } catch (error) {
    alerta$.innerHTML = alerta(error.message);
  }
}

const TEXTO_RETIRO = {
  uso_semantico: {
    titulo: 'Retirar el consentimiento de uso semántico',
    cuerpo: `<p>Se borran del store semántico <strong>todos los embeddings</strong> de esta
      persona. Sigue en el panel y se la puede seguir convocando.</p>`,
  },
  contacto_participacion: {
    titulo: 'Retirar el consentimiento de contacto',
    cuerpo: `<p>Sale del muestreo: se dan de baja sus membresías y deja de poder ser
      convocada. Sus embeddings quedan, porque los consintió por separado.</p>`,
  },
  todas: {
    titulo: 'Baja total del panel',
    cuerpo: `<p>Cascada completa e <strong>irreversible</strong>:</p>
      <ul>
        <li>se borra su PII de la bóveda;</li>
        <li>se borran sus embeddings del store semántico;</li>
        <li>sale del muestreo y de todos los paneles.</li>
      </ul>
      <p>Queda solo una lápida con el token opaco, para poder probar que el retiro se atendió.</p>`,
  },
};

async function retirar(idPersona, finalidad, nombre) {
  const texto = TEXTO_RETIRO[finalidad];
  const ok = await confirmar({
    titulo: texto.titulo,
    cuerpo: `<div class="aviso ${finalidad === 'todas' ? 'grave' : ''}">
      <h4>${esc(nombre || 'Panelista')}</h4>${texto.cuerpo}</div>`,
    textoOk: finalidad === 'todas' ? 'Dar de baja' : 'Retirar',
  });
  if (!ok) return;
  try {
    const resultado = await api.consentimientos.retirar(idPersona, finalidad);
    if (resultado.pii_borrada) {
      toast('Baja completa: PII borrada y embeddings eliminados.', 'ok');
      contexto.irA('panelistas');
    } else {
      toast('Consentimiento retirado y cascada aplicada.', 'ok');
      contexto.irA('panelistas', { idPersona });
    }
  } catch (error) {
    toast(error.message, 'err');
  }
}
