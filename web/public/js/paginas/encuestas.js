/* Encuestas — fielding, convocatoria e ingesta semántica (R1.5).

   Acá se ve el puente entre stores: la encuesta de la bóveda nace con un
   `ref_estudio`, y la ingesta escribe del lado semántico el cuestionario con
   ese mismo uuid y las respuestas con el `id_persona` de cada panelista.
   Del archivo de campo solo cruza el id de la plataforma traducido a
   `id_persona`: la PII se queda en la bóveda. */

import * as api from '../api.js';
import * as consentimiento from '../consentimiento.js';
import * as catalogo from '../catalogo.js';
import * as calidad from '../calidad.js';
import { editorDeTematicas, chipsDeTematicas } from '../tematicas.js';
import { editorDeClientes, chipsDeClientes } from '../clientes.js';
import * as canales from '../canales.js';
import * as estudio from '../estudio.js';
import {
  buscadorDePagina, esc, encabezado, token, vacio, cargando, toast, modal, cerrarModal,
  leerFormulario, activarTokens, fechaCorta, fechaHora, estado, alerta, confirmar,
} from '../ui.js';

// D108 — busca en lo suyo si ya se cambió de página.
const pantalla = buscadorDePagina();
const { $, $$ } = pantalla;

let contexto = {};

const ESTADO_ETIQUETA = { borrador: 'Borrador', en_campo: 'En campo', cerrada: 'Cerrada' };

export async function render(main, ctx) {
  pantalla.usar(main);
  contexto = ctx;
  if (ctx.contexto?.encuestaId) return renderDetalle(main, ctx.contexto.encuestaId);

  const panelId = ctx.contexto?.panelId || null;
  const tipo = ctx.contexto?.tipo || '';
  // R-ENC.2 — además del tipo, por estado y por cliente; se combinan.
  const estadoFiltro = ctx.contexto?.estado || '';
  const clienteFiltro = ctx.contexto?.clienteId || '';
  const [{ items }, { items: paneles }, { items: clientes }] = await Promise.all([
    api.encuestas.listar(panelId, tipo || undefined,
                         { estado: estadoFiltro, clienteId: clienteFiltro }),
    api.paneles.listar(),
    api.clientes.listar().catch(() => ({ items: [] })),
  ]);
  const filtros = { ...(panelId ? { panelId } : {}), ...(tipo ? { tipo } : {}),
                    ...(estadoFiltro ? { estado: estadoFiltro } : {}),
                    ...(clienteFiltro ? { clienteId: clienteFiltro } : {}) };

  main.innerHTML = encabezado('Encuestas', 'y estudios',
    'Cada encuesta es un estudio: sus datos, su audiencia y sus cargas. Todas sus '
    + 'cargas escriben en un mismo cuestionario.') + `
    <div class="card">
      <div class="card-header"><span class="card-header-title">
        ${panelId ? esc(paneles.find((p) => p.id === panelId)?.nombre || 'Panel') : 'Todas las encuestas'}
      </span>
        <div class="toolbar">
        <select class="fselect" id="f-tipo" style="width:auto">
          <option value="">De panel e independientes</option>
          <option value="panel" ${tipo === 'panel' ? 'selected' : ''}>De panel</option>
          <option value="independiente" ${tipo === 'independiente' ? 'selected' : ''}>Independientes</option>
        </select>
        <select class="fselect" id="f-estado" style="width:auto">
          <option value="">Todos los estados</option>
          ${Object.entries(ESTADO_ETIQUETA).map(([clave, texto]) =>
            `<option value="${clave}" ${estadoFiltro === clave ? 'selected' : ''}>${texto}</option>`).join('')}
        </select>
        <select class="fselect" id="f-cliente" style="width:auto">
          <option value="">Todos los clientes</option>
          ${(clientes || []).map((c) => `<option value="${c.id}"
            ${String(clienteFiltro) === String(c.id) ? 'selected' : ''}>${esc(c.nombre)}</option>`).join('')}
        </select></div></div>
      <div class="card-body tight">
        ${items.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Encuesta</th><th>Audiencia</th><th>Clientes</th><th>Campo</th><th>Estado</th>
            <th>Convocados</th><th>Respondieron</th><th>Cargas</th><th></th></tr></thead>
          <tbody>${items.map((e) => {
            const tasa = e.convocados ? Math.round((e.respondieron / e.convocados) * 100) : 0;
            return `<tr>
              <td class="td-strong">${esc(e.nombre)}</td>
              <td class="small">${e.tipo === 'independiente'
                ? `<span class="badge" data-origen="${esc(e.origen || '')}">${esc(
                  ORIGEN_ETIQUETA[e.origen] || 'independiente')}</span>`
                : `${esc(e.panel || '—')}${e.panel_estado === 'archivado' ? ' <span class="badge">archivado</span>' : ''}`}</td>
              <td>${chipsDeClientes(e.clientes || [])}</td>
              <td class="small">${e.fecha_campo ? fechaCorta(e.fecha_campo) : '—'}</td>
              <td>${puedeEditarEstudio()
                ? selectorDeEstado(e.estado, `data-estado-encuesta="${e.id}"`)
                : estado(e.estado, ESTADO_ETIQUETA[e.estado])}</td>
              <td class="mono" data-convocados>${e.con_convocatoria ? e.convocados
                : '<span class="muted" title="Nadie fue convocado desde el sistema">—</span>'}</td>
              <td><div style="display:flex;align-items:center;gap:0.5rem">
                <span class="mono">${e.respondieron ?? 0}</span>
                ${e.convocados ? `<span class="barra ${tasa >= 60 ? 'ok' : ''}"><span style="width:${tasa}%"></span></span>
                <span class="small muted">${tasa}%</span>` : ''}</div></td>
              <td class="mono">${e.cargas ?? 0}</td>
              <td class="right"><button class="btn btn-outline btn-sm" data-encuesta="${e.id}">Abrir</button></td>
            </tr>`;
          }).join('')}</tbody></table></div>`
          : vacio(Object.keys(filtros).length ? 'Ninguna encuesta cumple los filtros.'
            : 'Todavía no hay encuestas.', '📨')}
      </div>
    </div>
    <p class="small muted">Una encuesta <strong>independiente</strong> se crea acá, vacía, y
      su audiencia se arma a mano o desde consultas; también desde el resultado de una
      consulta («Crear encuesta») o sola al cargar panelistas desde la sección Panelistas.</p>`;

  $('#ph-acciones').innerHTML = `
    ${panelId ? `<button class="btn btn-outline" id="todas">Ver todas</button>` : ''}
    <button class="btn btn-orange" id="nueva">+ Nueva encuesta</button>`;
  if (panelId) $('#todas').onclick = () => contexto.irA('encuestas');
  $('#nueva').onclick = () => abrirNueva(paneles, panelId);
  const filtrar = (cambio) => {
    const nuevos = { ...filtros, ...cambio };
    Object.keys(nuevos).forEach((k) => { if (!nuevos[k]) delete nuevos[k]; });
    contexto.irA('encuestas', nuevos);
  };
  $('#f-tipo').onchange = (e) => filtrar({ tipo: e.target.value });
  $('#f-estado').onchange = (e) => filtrar({ estado: e.target.value });
  $('#f-cliente').onchange = (e) => filtrar({ clienteId: e.target.value });
  activarTokens(main);
  $$('[data-encuesta]', main).forEach((boton) => {
    boton.onclick = () => contexto.irA('encuestas', { encuestaId: Number(boton.dataset.encuesta) });
  });
  // R-CF.1 — también desde el listado, en cualquier dirección.
  $$('[data-estado-encuesta]', main).forEach((selector) => {
    selector.onchange = () => cambiarEstadoDeEncuesta(
      Number(selector.dataset.estadoEncuesta), selector.value,
      () => contexto.irA('encuestas', filtros));
  });
}

/* R-AU.3 (D90) — «Nueva encuesta», con un selector de tipo: de panel o
   independiente. Pide **los mismos datos del estudio que la carga**, con el
   mismo componente (`estudio.js`): si se suma un dato al estudio, aparece en
   los dos lados. Las temáticas se ponen a mano; las de IA llegan con la
   primera carga. Una independiente nace **sin audiencia**: se completa a mano
   (Agregar panelistas), desde una consulta o con sus cargas. Los paneles
   archivados no se ofrecen (R-EU.8). */
async function abrirNueva(paneles, panelPreseleccionado) {
  const activos = paneles.filter((p) => p.estado === 'activo');
  const [{ items: vocabulario }, { areas }] = await Promise.all([
    api.tematicas.listar().catch(() => ({ items: [] })),
    api.tematicas.taxonomia().catch(() => ({ areas: [] })),
  ]);
  let datos = null;
  let tematicas = null;
  const caja = modal({
    titulo: 'Nueva encuesta',
    ancho: '640px',
    cuerpo: `
      <div id="enc-alerta"></div>
      <div class="form-group"><label>Tipo</label>
        <select class="fselect" name="tipo" id="tipo-nueva">
          <option value="panel">De panel — su audiencia es un panel</option>
          <option value="independiente">Independiente — la audiencia se arma a mano o desde consultas</option>
        </select></div>
      <div class="form-group" id="grupo-panel"><label>Panel</label>
        <select class="fselect" name="panel_id">
          ${activos.map((p) => `<option value="${p.id}" ${p.id === panelPreseleccionado ? 'selected' : ''}>${esc(p.nombre)}</option>`).join('')}
        </select></div>
      ${estudio.campos({}, { etiquetaNombre: 'Nombre de la encuesta' })}
      <div class="form-group"><label>Temáticas (opcional)</label><div data-tematicas-nueva></div>
        <div class="field-hint">Las propuestas por IA llegan con la primera carga, a partir
          de las preguntas.</div></div>
      <div class="field-hint" id="ayuda-tipo"></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Crear', clase: 'btn-orange', onClick: async (c) => {
          const tipo = $('#tipo-nueva', c).value;
          const estudioElegido = datos.valor();
          if (!estudioElegido.nombre) {
            $('#enc-alerta', c).innerHTML = alerta('La encuesta necesita un nombre.');
            return;
          }
          try {
            const encuesta = await api.encuestas.crear({
              tipo, ...estudioElegido,
              ...(tipo === 'panel' ? { panel_id: Number($('[name="panel_id"]', c).value) } : {}),
              tematicas: tematicas.valor(),
            });
            cerrarModal();
            toast('Encuesta creada.', 'ok');
            contexto.irA('encuestas', { encuestaId: encuesta.id });
          } catch (error) {
            $('#enc-alerta', c).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  datos = estudio.activar(caja);
  tematicas = editorDeTematicas($('[data-tematicas-nueva]', caja), {
    vocabulario, areas, iniciales: [], puedeDesmarcar: false });
  const pintarTipo = () => {
    const independiente = $('#tipo-nueva', caja).value === 'independiente';
    $('#grupo-panel', caja).style.display = independiente ? 'none' : '';
    $('#ayuda-tipo', caja).innerHTML = independiente
      ? 'Nace <strong>sin audiencia</strong>: sumala a mano con «Agregar panelistas», '
        + 'desde una consulta con «Agregar audiencia desde una consulta», o con sus cargas.'
      : 'Al crearla se genera su <code>ref_estudio</code>, que es lo que después ata sus '
        + 'respuestas del lado semántico.';
  };
  $('#tipo-nueva', caja).onchange = pintarTipo;
  if (!activos.length) $('#tipo-nueva', caja).value = 'independiente';
  pintarTipo();
}

/* ── Detalle ────────────────────────────────────────────────────── */

const puedeEditarEstudio = () => ['admin', 'operaciones', 'analista'].includes(contexto.actor?.rol);
const puedeBorrarEncuesta = () => ['admin', 'dpo'].includes(contexto.actor?.rol);

async function renderDetalle(main, encuestaId) {
  // D108 — `contexto` es del módulo: con otra ficha abierta ya es el de ella,
  // y volver a esta la sacaría de la pantalla. Este es el de esta ficha.
  const { irA } = contexto;
  main.innerHTML = cargando();
  const encuesta = await api.encuestas.ver(encuestaId);
  const independiente = encuesta.tipo === 'independiente';
  const cerrada = encuesta.estado === 'cerrada';
  const panelArchivado = encuesta.panel_estado === 'archivado';

  main.innerHTML = encabezado(encuesta.nombre, '',
    `${independiente ? `Encuesta independiente ${ORIGEN_ETIQUETA[encuesta.origen] || ''}`.trim()
      : `De panel · ${esc(encuesta.panel || `#${encuesta.panel_id}`)}`}`
    + ` · campo ${encuesta.fecha_campo ? fechaCorta(encuesta.fecha_campo) : 'sin fecha'}`) + `
    <div class="grid-2" style="margin-bottom:1.25rem">
      <div class="card"><div class="card-header"><span class="card-header-title">Datos del estudio</span>
          ${puedeEditarEstudio() ? '<button class="btn btn-outline btn-sm" id="editar-estudio">Editar</button>' : ''}</div>
        <div class="card-body">
          <dl class="kv">
            <dt>Audiencia</dt><dd>${independiente
              ? (esDeCarga(encuesta)
                ? 'Independiente · llegó como archivo de respuestas, sin convocatoria'
                : 'Independiente · la foto de una consulta')
              : `De panel · ${esc(encuesta.panel || '')}${panelArchivado ? ' <span class="badge">archivado</span>' : ''}`}</dd>
            <dt>Estado</dt><dd><div class="toolbar">${puedeEditarEstudio()
                ? selectorDeEstado(encuesta.estado, 'id="estado-encuesta"')
                : estado(encuesta.estado, ESTADO_ETIQUETA[encuesta.estado])}
                <button class="btn btn-outline btn-sm" id="historial-estado">Historial</button></div>
              <div class="field-hint" id="efecto-estado">${esc(EFECTO_DEL_ESTADO[encuesta.estado] || '')}</div></dd>
            <dt>Encuesta en Alchemer</dt><dd>${encuesta.url_alchemer
              ? `<span class="mono small" data-url-alchemer>${esc(encuesta.url_alchemer)}</span>
                 <div class="field-hint">Cada panelista la recibe con su id_persona al final.</div>`
              : '<span class="muted" data-url-alchemer>Sin cargar</span>'}</dd>
            <dt>Público objetivo</dt><dd>${esc(encuesta.publico_objetivo || '—')}</dd>
            <dt>Clientes</dt><dd>${chipsDeClientes(encuesta.clientes || [])}</dd>
            ${encuesta.descripcion ? `<dt>Descripción</dt><dd>${esc(encuesta.descripcion)}</dd>` : ''}
            <dt>ref_estudio</dt>
            <dd>${token(encuesta.ref_estudio, encuesta.ref_estudio)}
              <div class="field-hint">La misma uuid identifica al cuestionario del lado semántico.
              Todas las cargas de la encuesta escriben en él.</div></dd>
          </dl>
        </div></div>
      <div class="card" style="margin-top:0"><div class="card-header"><span class="card-header-title">Participación</span>
          <button class="btn btn-outline btn-sm" id="composicion">${encuesta.con_convocatoria
            ? 'Convocados vs respondentes' : 'Composición de respondentes'}</button></div>
        <div class="card-body">
          <div class="grid-datos">
            <div class="tarjeta-dato"><div class="valor">${encuesta.con_convocatoria
              ? encuesta.convocados : '—'}</div>
              <div class="etiqueta">convocados</div></div>
            <div class="tarjeta-dato"><div class="valor">${encuesta.respondieron ?? 0}</div>
              <div class="etiqueta">respondieron</div></div>
            <div class="tarjeta-dato"><div class="valor">${encuesta.no_convocados ?? 0}</div>
              <div class="etiqueta">respondieron sin estar convocados</div></div>
          </div>
        </div></div>
    </div>
    <div class="card">
      <div class="card-header"><span class="card-header-title">Cargas</span>
        <div class="toolbar">
          <button class="btn btn-orange btn-sm" id="ingestar">+ Ingestar respuestas</button>
          <button class="btn btn-outline btn-sm hidden" id="obtener-whatsapp"
            title="Las respuestas que llegaron por los Flows de esta encuesta, por el mismo proceso que un SAV"
            >Obtener respuestas de WhatsApp</button>
          <button class="btn btn-outline btn-sm" id="reprocesar"
            title="Corregir textos, etiquetas o normalización de lo ya ingestado, sin volver a subir el archivo">
            Corregir y reprocesar</button>
        </div></div>
      <div class="card-body tight">${(encuesta.cargas || []).length ? `<div class="table-wrap"><table>
        <thead><tr><th>Carga</th><th>Cargada</th><th>Modo</th><th class="num">Personas</th><th></th></tr></thead>
        <tbody>${encuesta.cargas.map((c) => `<tr>
          <td class="td-strong">${esc(c.nombre)}</td>
          <td class="small">${esc(fechaHora(c.creado_en))}</td>
          <td class="small">${esc(c.modo_relevamiento_etiqueta || '—')}</td>
          <td class="num">${c.personas ?? 0}<div class="td-muted small">${c.personas_creadas ?? 0} creadas ·
            ${c.personas_reutilizadas ?? 0} reutilizadas</div></td>
          <td class="right"><button class="btn btn-outline btn-sm" data-carga="${c.id}">Ver</button></td>
        </tr>`).join('')}</tbody></table></div>`
        : `<p class="small muted" style="padding:1rem 1.5rem">Todavía no se ingestó ningún
           archivo. Cada archivo es una carga: un parcial y el final, o el telefónico y el
           web, son dos cargas de la misma encuesta, y una persona queda con una sola
           respuesta por pregunta (gana la última).</p>`}</div>
    </div>
    <div class="card">
      <div class="card-header"><span class="card-header-title">Temáticas del estudio</span>
        <div class="toolbar">
        ${puedeEditarEstudio() && encuesta.alchemer?.preguntas?.length
          ? '<button class="btn btn-outline btn-sm" id="proponer-desde-alchemer">Proponer desde Alchemer</button>' : ''}
        ${puedeEditarEstudio() && ((encuesta.cargas || []).length || encuesta.alchemer)
          ? '<button class="btn btn-orange btn-sm" id="guardar-tematicas">Guardar temáticas</button>' : ''}</div></div>
      <div class="card-body">
        <div id="tematicas-alerta"></div>
        <div id="tematicas">${chipsDeTematicas(encuesta.tematicas || [])}</div>
        <p class="small muted" style="margin-top:.6rem">Se proponen con la primera carga;
          una carga posterior propone solo para las preguntas que trae nuevas. Con la
          encuesta vinculada a Alchemer, se pueden proponer antes del campo.</p>
      </div>
    </div>
    ${encuesta.alchemer_id || encuesta.alchemer ? tarjetaDeAlchemer(encuesta) : ''}
    <div class="card">
      <div class="card-header">
        <span class="card-header-title" id="titulo-participacion">${esDeCarga(encuesta)
          ? 'Respondentes' : 'Convocatoria'}</span>
        <div class="toolbar">
          ${!independiente && !cerrada && !panelArchivado
            ? '<button class="btn btn-outline btn-sm" id="convocar">Convocar al panel</button>' : ''}
          ${puedeEditarEstudio() && !cerrada && !panelArchivado
            ? '<button class="btn btn-outline btn-sm" id="agregar-panelistas">Agregar panelistas</button>' : ''}
          ${puedeEditarEstudio() && !cerrada && !panelArchivado && !esDeCarga(encuesta)
            ? `<button class="btn btn-outline btn-sm" id="agregar-desde-consulta"
                title="Abre Consultas con el criterio que deja afuera a quien ya está en la audiencia">
                Agregar audiencia desde una consulta</button>` : ''}
          ${esDeCarga(encuesta) ? ''
            : '<button class="btn btn-outline btn-sm" id="muestra">Exportar muestra</button>'}
        </div>
      </div>
      ${esDeCarga(encuesta) ? `<p class="small muted" id="texto-participacion"
        style="padding:.6rem 1.5rem 0">Esta encuesta llegó como archivo de respuestas: nadie
        fue convocado desde el sistema. Se listan quienes respondieron.</p>`
        : independiente ? `<p class="small muted" id="texto-participacion"
        style="padding:.6rem 1.5rem 0">${encuesta.origen === 'consulta'
          ? 'La audiencia de esta encuesta es la foto de la consulta con que se creó, y se '
            + 'puede ampliar a mano o desde otra consulta.'
          : 'La audiencia de esta encuesta se arma a mano o desde consultas, en pasos.'}
        No se convoca a ningún panel.</p>` : ''}
      <div id="filtros-participacion"></div>
      <div class="card-body tight"><div id="participacion">${cargando('20vh')}</div></div>
      <div id="pasos-audiencia"></div>
    </div>
    <!-- D85 · R-CF.4 a R-CF.8 — los mensajes de la encuesta y su envío. -->
    <div class="card" id="tarjeta-mensajes">
      <div class="card-header"><span class="card-header-title">Mensajes</span>
        ${puedeEditarEstudio()
          ? '<button class="btn btn-orange btn-sm" id="nuevo-mensaje">+ Nuevo mensaje</button>' : ''}</div>
      <div class="card-body tight"><div id="mensajes">${cargando('12vh')}</div></div>
    </div>
    <div class="card">
      <div class="card-header"><span class="card-header-title">Cruce entre stores</span>
        <button class="btn btn-outline btn-sm" id="verificar">Verificar</button></div>
      <div class="card-body"><div id="cruce" class="muted small">
        Verificá que lo que quedó del lado semántico se corresponde con lo convocado acá.
      </div></div>
    </div>
    <!-- R-ASYNC.3 — dónde se pinta el avance de una carga en diferido. -->
    <div id="resultado"></div>`;

  $('#ph-acciones').innerHTML = `
    <button class="btn btn-outline" id="volver">‹ Encuestas</button>
    ${puedeBorrarEncuesta() ? '<button class="btn btn-outline texto-peligro" id="borrar-encuesta">Borrar la encuesta…</button>' : ''}`;
  $('#volver').onclick = () => contexto.irA('encuestas');
  // R-CF.1 — el estado en cualquier dirección; cada cambio queda registrado.
  $('#estado-encuesta')?.addEventListener('change', (e) => cambiarEstadoDeEncuesta(
    encuestaId, e.target.value, () => irA('encuestas', { encuestaId })));
  $('#historial-estado').onclick = () => abrirHistorialDeEstado(encuestaId);
  $('#borrar-encuesta')?.addEventListener('click', () => abrirBorradoDeEncuesta(encuesta));
  $('#editar-estudio')?.addEventListener('click', () => abrirDatosDeEncuesta(encuesta));
  $('#composicion').onclick = () => contexto.irA('composicion', { encuestaId });
  activarTokens(main);
  $$('[data-carga]', main).forEach((b) => {
    b.onclick = () => contexto.irA('cargas', { cargaId: Number(b.dataset.carga) });
  });

  $('#cambiar-enlace-alchemer')?.addEventListener('click', () => abrirCambioDeEnlace(encuesta));
  $('#actualizar-alchemer')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      const salida = await api.encuestas.vincularAlchemer(encuestaId);
      toast(salida.aviso || 'Cuestionario actualizado desde Alchemer.', salida.aviso ? 'err' : 'ok');
      irA('encuestas', { encuestaId });
    } catch (error) {
      toast(error.message, 'err');
      e.currentTarget.disabled = false;
    }
  });

  if (puedeEditarEstudio() && ((encuesta.cargas || []).length || encuesta.alchemer)) {
    const [{ items: vocabulario }, { areas }] = await Promise.all([
      api.tematicas.listar().catch(() => ({ items: [] })),
      api.tematicas.taxonomia().catch(() => ({ areas: [] })),
    ]);
    // D108 — si mientras tanto se abrió otra encuesta, lo que sigue
    // engancharía los botones de esta en la ficha de la otra.
    if (!main.isConnected) return;
    let editor = editorDeTematicas($('#tematicas', main), {
      vocabulario, areas, iniciales: encuesta.tematicas || [], puedeDesmarcar: false,
    });
    $('#guardar-tematicas').onclick = async (e) => {
      e.currentTarget.disabled = true;
      try {
        const { tematicas } = await api.encuestas.guardarTematicas(encuestaId, editor.valor());
        editor = editorDeTematicas($('#tematicas', main), {
          vocabulario, areas, iniciales: tematicas, puedeDesmarcar: false });
        $('#tematicas-alerta', main).innerHTML = '';
        toast('Temáticas guardadas.', 'ok');
      } catch (error) {
        $('#tematicas-alerta', main).innerHTML = alerta(error.message);
      } finally {
        e.currentTarget.disabled = false;
      }
    };
    /* R-ALC.4 (D97) — la propuesta con las preguntas traídas de Alchemer,
       antes del campo. Se suma al editor y no se guarda hasta «Guardar
       temáticas», como la propuesta de una carga (R-TEM.5). */
    $('#proponer-desde-alchemer')?.addEventListener('click', async (e) => {
      const boton = e.currentTarget;
      boton.disabled = true;
      boton.textContent = 'Proponiendo…';
      try {
        const salida = await api.encuestas.tematicasDesdeAlchemer(encuestaId);
        editor = editorDeTematicas($('#tematicas', main), {
          vocabulario, areas, iniciales: editor.valor(), puedeDesmarcar: false,
          propuesta: salida.propuesta, aviso: salida.aviso });
        $('#tematicas-alerta', main).innerHTML = salida.propuesta.length ? alerta(
          'Claude propuso temáticas a partir del cuestionario de Alchemer. Revisalas y '
          + 'apretá «Guardar temáticas»: nada se guardó todavía.', 'info') : '';
      } catch (error) {
        $('#tematicas-alerta', main).innerHTML = alerta(error.message);
      } finally {
        boton.disabled = false;
        boton.textContent = 'Proponer desde Alchemer';
      }
    });
  }

  $('#convocar')?.addEventListener('click', () => convocar(encuestaId));
  $('#agregar-panelistas')?.addEventListener('click', () => abrirAgregarPanelistas(
    encuesta, () => irA('encuestas', { encuestaId })));
  // R-AU.2 — la consulta se arma en la sección Consultas, con el criterio que
  // deja afuera a quien ya está en la audiencia puesto de antemano.
  $('#agregar-desde-consulta')?.addEventListener('click', () => contexto.irA('consultas', {
    agregarA: { id: encuesta.id, nombre: encuesta.nombre } }));
  encuestaEnPantalla = encuesta;
  cargarPasosDeAudiencia(encuesta);
  $('#nuevo-mensaje')?.addEventListener('click', () => abrirMensaje(encuesta));
  cargarMensajes(encuesta);
  $('#muestra')?.addEventListener('click', () => exportarMuestra(encuestaId));
  $('#ingestar').onclick = () => abrirNuevaCarga(encuesta);
  ofrecerRespuestasDeWhatsapp(encuesta);
  // R8.9 — corregir lo ya ingestado sin volver a subir el archivo. El avance
  // se sigue en esta misma ficha, como el de una carga.
  $('#reprocesar').onclick = async () => {
    const { abrirReproceso } = await import('./reproceso.js');
    abrirReproceso({ tipo: 'encuesta', id: encuesta.id, nombre: encuesta.nombre },
      (salida) => (salida?.trabajo_id
        ? seguirTrabajo(salida.trabajo_id,
                        { alTerminar: () => cargarParticipacion(
                          encuestaId, { respondentes: esDeCarga(encuesta) }) })
        : null));
  };
  $('#verificar').onclick = () => verificarCruce(encuestaId);

  await cargarParticipacion(encuestaId, { respondentes: esDeCarga(encuesta) });
  // R-ASYNC.3 — si alguna carga de esta encuesta quedó a medias, se retoma.
  // El trabajo se busca por su destino (la carga), no por algo que esta
  // pantalla hubiera guardado.
  for (const carga of encuesta.cargas || []) {
    if (!main.isConnected) return;
    // eslint-disable-next-line no-await-in-loop
    if (await retomarCargaEnCurso('carga', carga.id,
      { main, alTerminar: () => irA('encuestas', { encuestaId }) })) break;
  }
}

/* R-EU.1 — ingestar en una encuesta es abrir una carga (un archivo) y seguir
   el flujo de la sección Panelistas, el mismo modal. Los datos del estudio
   no se piden (R-EU.2): solo los del archivo. */
/* R-ALC.4 (D97) — el cuestionario de la encuesta de Alchemer, como
   referencia: para ver las preguntas y proponer temáticas antes del campo.
   No son las preguntas del store semántico: esas salen del SAV. */
function tarjetaDeAlchemer(encuesta) {
  const c = encuesta.alchemer;
  const preguntas = c?.preguntas || [];
  return `<div class="card" id="tarjeta-alchemer">
    <div class="card-header"><span class="card-header-title">Cuestionario de Alchemer</span>
      ${puedeEditarEstudio() ? `<div class="toolbar">
        <button class="btn btn-outline btn-sm" id="cambiar-enlace-alchemer">Cambiar enlace</button>
        <button class="btn btn-outline btn-sm" id="actualizar-alchemer"
        >Actualizar desde Alchemer</button></div>` : ''}</div>
    <div class="card-body">
      ${c?.aviso ? alerta(c.aviso, 'warn') : ''}
      <p class="small" id="enlace-alchemer">Enlace: ${encuesta.url_alchemer
        ? `<code>${esc(encuesta.url_alchemer)}</code>` : '<span class="muted">sin URL</span>'}${
        encuesta.alchemer_enlace_id ? ` <span class="muted">(enlace ${esc(encuesta.alchemer_enlace_id)})</span>`
          : ''}</p>
      ${c ? `<p class="small">«${esc(c.titulo || '')}» · encuesta <code>${esc(c.alchemer_id)}</code>
          · ${preguntas.length} pregunta(s)${c.captura_parametro
            ? ` · guarda el parámetro <code>${esc(c.parametro)}</code>` : ''}
          · actualizado ${esc(fechaHora(c.actualizado_en))}</p>
        ${preguntas.length ? `<details><summary class="small">Ver las preguntas</summary>
          <div class="table-wrap"><table>
            <thead><tr><th>Código</th><th>Pregunta</th><th>Tipo</th><th class="num">Opciones</th></tr></thead>
            <tbody>${preguntas.map((p) => `<tr><td><code>${esc(p.codigo)}</code></td>
              <td>${esc(p.texto)}</td><td class="small">${esc(p.tipo)}</td>
              <td class="num">${Object.keys(p.opciones || {}).length || '—'}</td></tr>`).join('')}</tbody>
          </table></div></details>` : ''}
        <p class="small muted">Es una referencia: las respuestas siguen entrando por el SAV.</p>`
        : `<p class="small muted">Vinculada a la encuesta <code>${esc(encuesta.alchemer_id)}</code>,
            pero su cuestionario todavía no se pudo traer.</p>`}
    </div></div>`;
}

/* R-ALB.5 (D99) — cambiar el enlace de Alchemer de una encuesta ya
   vinculada: es normal crear enlaces nuevos a medida que avanza el campo.
   Se listan todos (los activos por defecto) con nombre, estado y URL; la
   revisión sale de la misma ruta que guarda (`solo_revisar`) y, si hay
   mensajes de WhatsApp cuya plantilla apunta a la URL anterior, lo dice y
   pide confirmarlo con una casilla (R-CTL.1): quedan bloqueados hasta
   revisar sus plantillas. */
function abrirCambioDeEnlace(encuesta) {
  let enlaces = [];
  let revision = null;
  const caja = modal({
    titulo: `Cambiar el enlace de Alchemer — ${encuesta.nombre}`,
    ancho: '640px',
    cuerpo: `
      <div id="enlace-alerta"></div>
      <p class="small">Actual: <code>${esc(encuesta.url_alchemer || '—')}</code></p>
      <div class="form-group"><label>Enlace</label>
        <select class="fselect" id="enlace-nuevo" disabled>
          <option>Trayendo los enlaces de Alchemer…</option></select>
        <label class="check small"><input type="checkbox" id="enlace-cerrados" />
          Mostrar también los enlaces cerrados</label></div>
      <div id="enlace-revision"></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar el enlace', clase: 'btn-orange', onClick: async (c) => {
          const boton = $('.modal-foot [data-accion="1"]', c);
          if (!revision?.cambia) { cerrarModal(); return; }
          if (revision.avisos?.length && !$('#enlace-confirmo', c)?.checked) {
            $('#enlace-alerta', c).innerHTML = alerta(
              'Confirmá que entendés que esos mensajes quedan bloqueados hasta revisar sus plantillas.');
            return;
          }
          boton.disabled = true;
          try {
            await api.encuestas.cambiarEnlaceAlchemer(encuesta.id, $('#enlace-nuevo', c).value);
            cerrarModal();
            toast('Enlace de Alchemer cambiado.', 'ok');
            contexto.irA('encuestas', { encuestaId: encuesta.id });
          } catch (error) {
            $('#enlace-alerta', c).innerHTML = alerta(error.message);
            boton.disabled = false;
          }
        } },
    ],
  });
  const select = $('#enlace-nuevo', caja);
  const revisar = async () => {
    const revision$ = $('#enlace-revision', caja);
    revision = null;
    if (!select.value) return;
    revision$.innerHTML = '<p class="small muted">Revisando…</p>';
    try {
      revision = await api.encuestas.cambiarEnlaceAlchemer(encuesta.id, select.value, true);
      revision$.innerHTML = `<p class="small" data-enlace-nueva>Nueva: <code>${esc(revision.url_nueva)}</code>${
        revision.cambia ? '' : ' <span class="muted">(es la misma)</span>'}</p>
        ${(revision.avisos || []).map((a) => alerta(a.mensaje, 'warn')).join('')}
        ${revision.avisos?.length ? `<label class="check small"><input type="checkbox" id="enlace-confirmo" />
          Entiendo: esos mensajes quedan bloqueados al enviar hasta revisar sus plantillas.</label>` : ''}`;
    } catch (error) {
      revision$.innerHTML = alerta(error.message, 'warn');
    }
  };
  const pintar = () => {
    const visibles = enlaces.filter((e) => e.activo || $('#enlace-cerrados', caja).checked
      || e.id === encuesta.alchemer_enlace_id);
    select.innerHTML = visibles.map((e) => `<option value="${esc(e.id)}" ${
      e.id === encuesta.alchemer_enlace_id ? 'selected' : ''}>${esc(e.nombre)} · ${
      esc(e.estado || '—')} · ${esc(e.url)}</option>`).join('');
    select.disabled = !visibles.length;
    revisar();
  };
  select.onchange = revisar;
  $('#enlace-cerrados', caja).onchange = pintar;
  api.alchemer.enlaces(encuesta.alchemer_id)
    .then((d) => { enlaces = d.items || []; pintar(); })
    .catch((error) => {
      select.innerHTML = '';
      $('#enlace-alerta', caja).innerHTML = alerta(
        `${error.message} Probá de nuevo en un momento.`, 'warn');
    });
  return caja;
}

/* R-WA.6 (D98) — «Obtener respuestas de WhatsApp». Solo aparece si la
   encuesta tiene respuestas de sus Flows, y dice cuántas personas son nuevas
   desde la última carga: las demás quedan «repetida» (D94). */
async function ofrecerRespuestasDeWhatsapp(encuesta) {
  const boton = $('#obtener-whatsapp');
  if (!boton) return;
  let resumen;
  try {
    resumen = await api.encuestas.whatsapp(encuesta.id);
  } catch {
    return; // sin permiso o sin la 0038: el botón no se ofrece
  }
  if (!resumen.personas) return;
  boton.textContent = `Obtener respuestas de WhatsApp (${resumen.nuevas} nueva${
    resumen.nuevas === 1 ? '' : 's'})`;
  boton.classList.remove('hidden');
  boton.onclick = () => abrirObtenerWhatsapp(encuesta, resumen);
}

function abrirObtenerWhatsapp(encuesta, resumen) {
  const { irA } = contexto; // el de esta ficha: la ingesta termina mucho después
  const caja = modal({
    titulo: `Respuestas de WhatsApp — ${encuesta.nombre}`,
    ancho: '560px',
    cuerpo: `
      <div id="wa-alerta"></div>
      <div class="stat-grid" id="wa-resumen">
        <div class="stat s-total"><label>Personas que respondieron</label>
          <strong>${resumen.personas}</strong></div>
        <div class="stat"><label>Nuevas desde la última carga</label>
          <strong data-nuevas>${resumen.nuevas}</strong></div>
        <div class="stat"><label>Ya cargadas (quedan «repetida»)</label>
          <strong>${resumen.repetidas}</strong></div>
      </div>
      ${resumen.inconsistencias ? alerta(`${resumen.inconsistencias} respuesta(s) traen un `
        + 'flow_token que no coincide con la persona a la que se le envió el mensaje. La '
        + 'identidad es la del envío.', 'warn') : ''}
      <p class="small">Se arma un archivo con una fila por persona (su última respuesta) y
        el texto de cada pregunta y de cada opción sale de la definición del Flow en Meta.
        Sigue el mismo proceso que un SAV: revisión, calidad del dato, temáticas y carga
        incremental. La identidad es la del envío: el <code>id_persona</code> de quien
        recibió el mensaje.</p>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Continuar', clase: 'btn-orange', onClick: async (caja) => {
          const boton = $('.modal-foot [data-accion="1"]', caja);
          boton.disabled = true;
          try {
            const datos = await api.encuestas.whatsappArchivo(encuesta.id);
            const bytes = Uint8Array.from(atob(datos.archivo_base64), (c) => c.charCodeAt(0));
            const archivo = new File([bytes], datos.nombre, { type: 'application/octet-stream' });
            const carga = await api.encuestas.nuevaCarga(encuesta.id, {
              nombre: `WhatsApp — ${new Date().toISOString().slice(0, 10)}`,
              tipo_datos_origen: 'encuesta', modo_relevamiento: 'whatsapp',
            });
            cerrarModal();
            abrirCargaDePanelistas(carga,
              () => irA('encuestas', { encuestaId: encuesta.id }), null,
              { archivo, aviso: (datos.avisos || []).join(' ') || null });
          } catch (error) {
            $('#wa-alerta', caja).innerHTML = alerta(error.message);
            boton.disabled = false;
          }
        } },
    ],
  });
  return caja;
}

function abrirNuevaCarga(encuesta) {
  const { irA } = contexto; // el de esta ficha: la ingesta termina mucho después
  const caja = modal({
    titulo: `Ingestar respuestas — ${encuesta.nombre}`,
    ancho: '560px',
    cuerpo: `
      <div id="carga-alerta"></div>
      <p class="small muted">Cada archivo es una carga de esta encuesta. Los datos del
        estudio (fecha, público objetivo, clientes, temáticas) ya están en la encuesta.</p>
      <div class="form-group"><label>Nombre del archivo o de la carga</label>
        <input type="text" name="nombre" placeholder="Parcial telefónico"
               value="${esc(encuesta.nombre)}" /></div>
      ${camposDeArchivo()}`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Continuar', clase: 'btn-orange', onClick: async (caja) => {
          const datos = leerFormulario(caja);
          try {
            const carga = await api.encuestas.nuevaCarga(encuesta.id, {
              nombre: datos.nombre, tipo_datos_origen: datos.tipo_datos_origen,
              tipo_datos_origen_otro: datos.tipo_datos_origen_otro,
              modo_relevamiento: datos.modo_relevamiento,
              modo_relevamiento_otro: datos.modo_relevamiento_otro,
            });
            cerrarModal();
            abrirCargaDePanelistas(carga,
              () => irA('encuestas', { encuestaId: encuesta.id }));
          } catch (error) {
            $('#carga-alerta', caja).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  activarCamposDeArchivo(caja);
}

let opcionesDeArchivo = null;
/* El tipo de datos y el modo de relevamiento: los vocabularios vienen del
   servidor (`GET /cargas`, `opciones`), no se repiten acá. */
function camposDeArchivo() {
  const campos = [
    ['tipo_datos_origen', 'Tipo de datos de origen'],
    ['modo_relevamiento', 'Modo de relevamiento'],
  ];
  return `<div class="form-row">${campos.map(([campo, etiqueta]) => `
    <div class="form-group"><label>${etiqueta}</label>
      <select class="fselect" name="${campo}" data-clasificacion="${campo}">
        <option value="">— Elegir —</option></select>
      <input type="text" name="${campo}_otro" placeholder="Especificar"
             style="display:none;margin-top:.4rem" data-otro="${campo}" />
    </div>`).join('')}</div>`;
}

async function activarCamposDeArchivo(caja) {
  if (!opcionesDeArchivo) {
    opcionesDeArchivo = (await api.cargas.listar().catch(() => ({}))).opciones || {};
  }
  $$('[data-clasificacion]', caja).forEach((select) => {
    const campo = select.dataset.clasificacion;
    select.innerHTML += (opcionesDeArchivo[campo] || []).map(
      (o) => `<option value="${esc(o.clave)}">${esc(o.etiqueta)}</option>`).join('');
    select.onchange = () => {
      $(`[data-otro="${campo}"]`, caja).style.display = select.value === 'otro' ? '' : 'none';
    };
  });
}

/* R-EU.2 — corregir los datos del estudio: se ven en todas sus cargas y en
   las fichas de sus panelistas sin tocar a nadie. */
function abrirDatosDeEncuesta(encuesta) {
  let datos = null;
  const caja = modal({
    titulo: 'Datos del estudio',
    ancho: '600px',
    // R-AU.3 — el mismo formulario que la carga y que «Nueva encuesta».
    cuerpo: `<div id="estudio-alerta"></div>${estudio.campos(encuesta, { etiquetaNombre: 'Nombre' })}`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar', clase: 'btn-orange', onClick: async (c) => {
          try {
            const salida = await api.encuestas.editar(encuesta.id, datos.valor());
            const avisos = (salida.avisos || []).map((a) => a.mensaje);
            cerrarModal();
            // R-CTL.1 — cambiar la URL con mensajes de WhatsApp ya armados:
            // esos mensajes quedan bloqueados al enviar hasta revisarlos.
            toast(['Datos del estudio actualizados.', ...avisos].join(' '),
                  avisos.length ? 'warn' : 'ok');
            contexto.irA('encuestas', { encuestaId: encuesta.id });
          } catch (error) {
            $('#estudio-alerta', c).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  datos = estudio.activar(caja, encuesta);
}

/* R-EU.9 — borrar un estudio: «estos datos no tienen que estar más». La vista
   previa sale de la misma ruta que borra; las personas siempre quedan. */
async function abrirBorradoDeEncuesta(encuesta) {
  let previa;
  try {
    previa = await api.encuestas.previaDeBorrado(encuesta.id);
  } catch (error) {
    toast(error.message, 'err');
    return;
  }
  const caja = modal({
    titulo: 'Borrar la encuesta',
    ancho: '600px',
    cuerpo: `
      <div id="borrado-alerta"></div>
      <div class="aviso grave"><h4>Es irreversible</h4>
        <p>Se borran sus <strong>${previa.respuestas_a_borrar}</strong> respuesta(s) del store
        semántico, sus <strong>${previa.participaciones_a_borrar}</strong> participación(es) y
        sus <strong>${previa.cargas_a_borrar}</strong> carga(s), con sus temáticas por
        panelista. Conviene tener un respaldo reciente de las dos bases.</p></div>
      <p>Las <strong>${previa.personas_que_se_conservan}</strong> persona(s) de sus cargas
        <strong>se conservan</strong>, con sus datos demográficos. Para deshacer lo que trajo
        un archivo, personas incluidas, se borra la carga, no la encuesta.</p>
      <div class="form-group"><label>Para confirmar, escribí el nombre de la encuesta:
        <span class="etiqueta-literal">${esc(encuesta.nombre)}</span></label>
        <input type="text" name="confirmacion" autocomplete="off" /></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Borrar la encuesta', clase: 'btn-danger', onClick: async (caja) => {
          try {
            const salida = await api.encuestas.borrar(
              encuesta.id, leerFormulario(caja).confirmacion || '');
            cerrarModal();
            toast(`Encuesta borrada: ${salida.respuestas_borradas} respuesta(s), `
              + `${salida.participaciones_borradas} participación(es).`, 'ok');
            contexto.irA('encuestas');
          } catch (error) {
            $('#borrado-alerta', caja).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  const boton = $('.modal-foot .btn-danger', caja);
  const campo = $('[name="confirmacion"]', caja);
  boton.disabled = true;
  campo.oninput = () => { boton.disabled = campo.value.trim() !== encuesta.nombre.trim(); };
}


export async function retomarCargaEnCurso(destinoTipo, destinoId, opciones = {}) {
  try {
    // `destino_id` puede ir vacío: la pantalla de panelistas no sabe de qué
    // carga sin panel se trata —se crea una por vez y no hay listado—, pero
    // sí quiere retomar la que haya quedado a medias.
    const { items } = await api.ingestas.listar({
      destino_tipo: destinoTipo,
      ...(destinoId ? { destino_id: destinoId } : {}),
      limite: 1,
    });
    const ultima = (items || [])[0];
    if (!ultima || ultima.terminal) return null;
    // D108 — el avance se pinta en la página que lo pidió: si ya se cambió de
    // página no hay dónde, y se retoma al volver.
    if (opciones.main && !opciones.main.isConnected) return null;
    await reanudarIngesta(ultima.trabajo_id,
                          { esCarga: destinoTipo === 'carga', ...opciones });
    return ultima;
  } catch {
    // Que no haya cargas, o que la ruta no esté todavía, no es motivo para
    // romper la ficha entera.
    return null;
  }
}

/* PEDIDO encuestas sin convocatoria — una independiente viene de una consulta
   (tiene audiencia) o de una carga (un archivo de respuestas, sin audiencia),
   y se muestran distinto. El origen lo fija el servidor al crearla. */
const ORIGEN_ETIQUETA = {
  consulta: 'desde una consulta',
  carga: 'desde una carga',
};
const esDeCarga = (encuesta) => encuesta.origen === 'carga';

/* R-ENC.1 (D90) — la lista de respondentes o de convocatoria, de a 50 y
   paginada **en el servidor**: con más de mil personas, traerlas todas dejaba
   la pantalla sin forma de encontrar a nadie. Se busca por nombre o
   identificador y se filtra por respondió, convocado y mensaje recibido. Los
   filtros y la búsqueda se mantienen al cambiar de página; cambiar un filtro
   vuelve a la primera. */
const filtrosDeParticipacion = {};
// Los mensajes de cada encuesta, para el filtro y el envío a una persona.
const mensajesDeEncuesta = {};
// La encuesta de la ficha abierta: el envío a una persona la recarga al terminar.
let encuestaEnPantalla = null;

/* R-SEG.1 (D102) — el estado de una persona con un mensaje es el de su
   **último** envío. «Con error» es un último envío fallido; «No enviado»,
   ninguno. Las etiquetas son las de `mensajes.ESTADOS_DE_SEGUIMIENTO`. */
const ESTADOS_DE_SEGUIMIENTO = {
  no_enviado: 'No enviado', enviado: 'Enviado', entregado: 'Entregado',
  leido: 'Leído', fallido: 'Con error',
};
// Elegir un mensaje sin tocar los estados muestra a quien lo recibió.
const LO_RECIBIERON = ['enviado', 'entregado', 'leido'];
const CLASE_DE_SEGUIMIENTO = {
  no_enviado: '', enviado: 'badge-on', entregado: 'badge-on', leido: 'badge-on',
  fallido: 'badge-off',
};

function celdaDeEstadoDeMensaje(p) {
  const e = p.estado_mensaje;
  if (!e) return '<td class="small muted">—</td>';
  return `<td class="small" data-estado-mensaje="${esc(e.estado)}">
    <span class="badge ${CLASE_DE_SEGUIMIENTO[e.estado] || ''}">${esc(e.etiqueta)}</span>
    ${e.actualizado_en ? `<div class="td-muted small">${esc(fechaHora(e.actualizado_en))}</div>` : ''}
    ${e.motivo_etiqueta ? `<div class="small texto-peligro" data-motivo-fallo="${esc(e.motivo)}"
      title="${esc(e.error || '')}">${esc(e.motivo_etiqueta)}</div>` : ''}</td>`;
}

async function cargarParticipacion(encuestaId, { respondentes = false, pagina = 1 } = {}) {
  const contenedor = $('#participacion');
  if (!contenedor) return;
  const filtros = filtrosDeParticipacion[encuestaId]
    || (filtrosDeParticipacion[encuestaId] = { buscar: '', respondio: '', convocado: '',
                                               mensaje_id: '', estados: [...LO_RECIBIERON] });
  // Los filtros (y la lista de mensajes que el envío a una persona necesita)
  // se piden a la par de la página, no antes.
  const filtrosListos = pintarFiltrosDeParticipacion(encuestaId, filtros, respondentes);
  const { estados, ...simples } = filtros;
  const consulta = Object.fromEntries(Object.entries({ ...simples, pagina })
    .filter(([, v]) => v !== '' && v != null));
  // R-SEG.1 — sin ninguna casilla marcada, todos los estados: un filtro vacío
  // no es «nadie».
  if (filtros.mensaje_id) {
    consulta.estado_mensaje = (estados.length ? estados
      : Object.keys(ESTADOS_DE_SEGUIMIENTO)).join(',');
  }
  const [salida] = await Promise.all([api.encuestas.participacion(encuestaId, consulta),
                                      filtrosListos]);
  const { items } = salida;
  const hayFiltros = ['buscar', 'respondio', 'convocado', 'mensaje_id'].some((k) => filtros[k]);
  if (!items.length) {
    contenedor.innerHTML = vacio(hayFiltros ? 'Nadie cumple la búsqueda o los filtros.'
      : respondentes ? 'Todavía no respondió nadie.' : 'Todavía no se convocó a nadie.', '📭');
    return;
  }
  const { conteos } = salida;
  const persona = (p) => `<td><div class="td-strong">${esc(p.nombre || 'Sin nombre')}</div>
            <div class="td-muted small">${esc(p.email || '—')}</div></td>
          <td class="mono small">${esc(p.id_en_origen || '—')}</td>`;
  const semantico = (p) => `<td>${p.consiente_semantico
            ? '<span class="badge badge-on">Sí</span>'
            : '<span class="badge badge-off">No</span>'}</td>`;
  // Panelista: tiene una membresía activa en algún panel. Independiente:
  // no tiene panel, llegó solo por archivos.
  const panel = (p) => `<td data-panel-de-persona>${p.es_panelista
            ? '<span class="badge badge-on">panelista</span>'
            : '<span class="badge">independiente</span>'}</td>`;
  // Abre la ficha completa de la bóveda: queda registrada como
  // reidentificación, igual que desde Panelistas.
  // R-SEG.3 — mandarle un mensaje a esta persona, con las mismas reglas que
  // el envío masivo. Solo en la convocatoria y para quien envía.
  const enviable = !respondentes && puedeEnviarMensajes()
    && (mensajesDeEncuesta[encuestaId] || []).length;
  const ficha = (p) => `<td class="right"><div class="toolbar" style="justify-content:flex-end">
            ${enviable ? `<button class="btn btn-outline btn-sm" data-enviar-a="${esc(p.id_persona)}"
              >Enviar mensaje</button>` : ''}
            <button class="btn btn-outline btn-sm"
            data-ficha="${esc(p.id_persona)}">Ver ficha</button></div></td>`;
  const conEstado = !!filtros.mensaje_id;
  const columnaDeEstado = conEstado ? '<th>Estado del mensaje</th>' : '';
  const estadoDe = (p) => (conEstado ? celdaDeEstadoDeMensaje(p) : '');
  // Los conteos son de toda la encuesta; panelistas e independientes, de la
  // página que se ve.
  const panelistas = items.filter((p) => p.es_panelista).length;
  const pie = `<div class="paginacion" data-paginacion-participacion>
      <span class="p-info">${respondentes
        ? `${conteos.respondieron} respondentes · ${panelistas} panelistas ·
           ${items.length - panelistas} independientes${salida.paginas > 1 ? ' en esta página' : ''}`
        : `${conteos.convocados} convocados · ${conteos.respondieron} respondieron${
          conteos.no_convocados ? ` · ${conteos.no_convocados} sin estar convocados` : ''}`}</span>
      <span class="p-info small muted" data-pagina-de>Página ${salida.pagina} de ${salida.paginas} ·
        ${salida.total} personas${hayFiltros ? ' con estos filtros' : ''}</span>
      <div class="toolbar">
        <button class="btn btn-outline btn-sm" data-pagina-participacion="${salida.pagina - 1}"
          ${salida.pagina <= 1 ? 'disabled' : ''}>‹ Anterior</button>
        <button class="btn btn-outline btn-sm" data-pagina-participacion="${salida.pagina + 1}"
          ${salida.pagina >= salida.paginas ? 'disabled' : ''}>Siguiente ›</button>
      </div></div>`;
  // Una encuesta que llegó como archivo no tiene convocatoria: no hay
  // columna «Convocado», sino cuándo respondió (o se cargó).
  contenedor.innerHTML = respondentes ? `
    <div class="table-wrap"><table>
      <thead><tr><th>Panelista</th><th>Id en el origen</th><th>Panel</th><th>Convocatoria</th>
        <th>Respondió / cargado</th><th>Mensajes</th>${columnaDeEstado}<th>Uso semántico</th><th></th></tr></thead>
      <tbody>${items.map((p) => `
        <tr data-fila-participacion>${persona(p)}
          ${panel(p)}
          <td data-convocado>${p.convocado ? '<span class="badge badge-on">convocado</span>'
            : '<span class="badge" title="Respondió sin haber sido convocado desde el sistema">no convocado</span>'}</td>
          <td class="small" data-respondio-en>${fechaCorta(p.respondio_en || p.registrado_en)}</td>
          ${celdaDeMensajes(p)}
          ${estadoDe(p)}
          ${semantico(p)}
          ${ficha(p)}
        </tr>`).join('')}</tbody></table></div>${pie}`
    : `
    <div class="table-wrap"><table>
      <thead><tr><th>Panelista</th><th>Id en el origen</th><th>Panel</th><th>Convocado</th>
        <th>Respondió</th><th>Mensajes</th>${columnaDeEstado}<th>Uso semántico</th><th></th></tr></thead>
      <tbody>${items.map((p) => `
        <tr data-fila-participacion>${persona(p)}
          ${panel(p)}
          <td class="small" data-convocado>${p.convocado ? fechaCorta(p.convocado_en)
            : '<span class="badge" title="Respondió sin haber sido convocado">no convocado</span>'}</td>
          <td>${p.respondio ? estado('completa', 'Sí') : estado('no_ficho', 'No')}</td>
          ${celdaDeMensajes(p)}
          ${estadoDe(p)}
          ${semantico(p)}
          ${ficha(p)}
        </tr>`).join('')}</tbody></table></div>${pie}`;
  contenedor.querySelectorAll('[data-ficha]').forEach((boton) => {
    boton.onclick = () => contexto.irA('panelistas', { idPersona: boton.dataset.ficha });
  });
  const porPersona = Object.fromEntries(items.map((p) => [p.id_persona, p]));
  contenedor.querySelectorAll('[data-enviar-a]').forEach((boton) => {
    boton.onclick = () => abrirEnvioIndividual(encuestaId, porPersona[boton.dataset.enviarA],
                                               filtros.mensaje_id);
  });
  contenedor.querySelectorAll('[data-pagina-participacion]').forEach((boton) => {
    boton.onclick = () => cargarParticipacion(encuestaId, {
      respondentes, pagina: Number(boton.dataset.paginaParticipacion) });
  });
}

/* Los filtros de la lista: se pintan una vez y se conservan entre páginas. */
async function pintarFiltrosDeParticipacion(encuestaId, filtros, respondentes) {
  const caja = $('#filtros-participacion');
  if (!caja || caja.dataset.encuesta === String(encuestaId)) return;
  caja.dataset.encuesta = String(encuestaId);
  const { items: mensajesDeLaEncuesta } = await api.mensajes.listar(encuestaId)
    .catch(() => ({ items: [] }));
  mensajesDeEncuesta[encuestaId] = mensajesDeLaEncuesta;
  const opcion = (valor, texto, actual) =>
    `<option value="${valor}" ${String(actual) === String(valor) ? 'selected' : ''}>${texto}</option>`;
  caja.innerHTML = `<div class="toolbar filtros-participacion" style="padding:.6rem 1.5rem 0">
      <input type="search" class="finput" id="buscar-participacion" style="max-width:240px"
        placeholder="Buscar por nombre o identificador" value="${esc(filtros.buscar)}" />
      <select class="fselect" id="f-respondio" style="width:auto">
        ${opcion('', 'Respondió: todos', filtros.respondio)}${opcion('si', 'Respondió', filtros.respondio)}
        ${opcion('no', 'No respondió', filtros.respondio)}</select>
      ${respondentes ? '' : `<select class="fselect" id="f-convocado" style="width:auto">
        ${opcion('', 'Convocado: todos', filtros.convocado)}${opcion('si', 'Convocado', filtros.convocado)}
        ${opcion('no', 'Sin convocar', filtros.convocado)}</select>`}
      ${mensajesDeLaEncuesta.length ? `<select class="fselect" id="f-mensaje" style="width:auto">
        ${opcion('', 'Mensaje: todos', filtros.mensaje_id)}
        ${mensajesDeLaEncuesta.map((m) => opcion(m.id, esc(m.nombre), filtros.mensaje_id)).join('')}
        </select>
        <span class="small" id="f-estados" data-filtro-estados
          ${filtros.mensaje_id ? '' : 'hidden'}>${Object.entries(ESTADOS_DE_SEGUIMIENTO)
          .map(([clave, texto]) => `<label class="check small" style="margin-right:.5rem">
            <input type="checkbox" value="${clave}" data-estado-filtro="${clave}"
              ${filtros.estados.includes(clave) ? 'checked' : ''} /> ${texto}</label>`).join('')}
        </span>` : ''}
    </div>`;
  const cambiar = (clave, valor) => {
    filtrosDeParticipacion[encuestaId][clave] = valor;
    cargarParticipacion(encuestaId, { respondentes, pagina: 1 });
  };
  let espera = null;
  $('#buscar-participacion', caja).oninput = (e) => {
    clearTimeout(espera);
    espera = setTimeout(() => cambiar('buscar', e.target.value.trim()), 300);
  };
  $('#f-respondio', caja).onchange = (e) => cambiar('respondio', e.target.value);
  $('#f-convocado', caja)?.addEventListener('change', (e) => cambiar('convocado', e.target.value));
  $('#f-mensaje', caja)?.addEventListener('change', (e) => {
    $('#f-estados', caja).hidden = !e.target.value;
    cambiar('mensaje_id', e.target.value);
  });
  $$('[data-estado-filtro]', caja).forEach((casilla) => {
    casilla.onchange = () => cambiar('estados',
      $$('[data-estado-filtro]', caja).filter((c) => c.checked).map((c) => c.value));
  });
}

/* P1 · R-SEG.1 — un contador de Mensajes lleva a la convocatoria filtrada
   por ese mensaje y ese estado. */
function filtrarPorMensaje(encuesta, mensajeId, estados) {
  filtrosDeParticipacion[encuesta.id] = {
    ...(filtrosDeParticipacion[encuesta.id] || { buscar: '', respondio: '', convocado: '' }),
    mensaje_id: String(mensajeId), estados,
  };
  const caja = $('#filtros-participacion');
  if (caja) delete caja.dataset.encuesta;     // se vuelven a pintar con lo elegido
  cargarParticipacion(encuesta.id, { respondentes: esDeCarga(encuesta) });
  $('#titulo-participacion')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* R-AU.2 — cómo se armó la audiencia desde consultas, paso a paso: quién,
   cuándo, con qué modo y semilla, y cuántas personas entraron. */
const MODO_DE_SELECCION = {
  ranking: 'Por ranking', aleatorio: 'Aleatorio (sorteo)', segmento_completo: 'Segmento completo',
};

async function cargarPasosDeAudiencia(encuesta) {
  const caja = $('#pasos-audiencia');
  if (!caja) return;
  const { items } = await api.encuestas.pasosDeAudiencia(encuesta.id).catch(() => ({ items: [] }));
  if (!items.length) { caja.innerHTML = ''; return; }
  caja.innerHTML = `<div class="card-body" style="padding-top:0">
      <h4 class="small" style="margin:.5rem 0">Cómo se armó la audiencia</h4>
      <div class="table-wrap"><table id="tabla-pasos-audiencia">
        <thead><tr><th>Cuándo</th><th>Quién</th><th>Cómo</th><th>Semilla</th>
          <th class="num">En la selección</th><th class="num">Entraron</th><th>Afuera</th></tr></thead>
        <tbody>${items.map((p, i) => `<tr data-paso="${i}">
          <td class="small"><button type="button" class="btn-link" data-desplegar-paso="${i}"
            aria-expanded="false" title="Ver los criterios">▸</button>
            ${esc(fechaHora(p.creado_en))}</td>
          <td class="small">${esc(p.actor)}</td>
          <td class="small">${esc(MODO_DE_SELECCION[p.modo] || p.modo)}${p.via === 'crear_desde_consulta'
            ? ' · al crearla' : ''}</td>
          <td class="mono small">${esc(p.semilla || '—')}</td>
          <td class="num">${p.en_la_seleccion}</td>
          <td class="num">${p.agregadas}</td>
          <td class="small">${Object.entries(p.excluidas || {}).filter(([, n]) => n)
            .map(([m, n]) => `${n} ${esc(m.replaceAll('_', ' '))}`).join(' · ') || '—'}</td>
        </tr>
        <tr data-detalle-paso="${i}" hidden><td colspan="7">${detalleDePaso(p, i)}</td></tr>`)
          .join('')}</tbody></table></div></div>`;
  $$('[data-desplegar-paso]', caja).forEach((boton) => {
    boton.onclick = () => {
      const detalle = $(`[data-detalle-paso="${boton.dataset.desplegarPaso}"]`, caja);
      detalle.hidden = !detalle.hidden;
      boton.textContent = detalle.hidden ? '▸' : '▾';
      boton.setAttribute('aria-expanded', String(!detalle.hidden));
    };
  });
  $$('[data-revisar-consulta]', caja).forEach((boton) => {
    const paso = items[Number(boton.dataset.revisarConsulta)];
    boton.onclick = () => contexto.irA('consultas', { revisar: {
      definicion: { ...paso.definicion, semilla: paso.semilla || paso.definicion?.semilla },
      encuesta: encuesta.nombre, fecha: fechaHora(paso.creado_en),
      vigente: paso.descripcion?.vigente } });
  });
}

/* R-CON.1 (D102) — lo que pidió el paso, en palabras: criterios, panel,
   modo, semilla, cuántas se pidieron y cuántas entraron. Lo que nombra algo
   que ya no existe se muestra como se guardó y se marca. */
function detalleDePaso(p, indice) {
  const d = p.descripcion || { criterios: [] };
  const linea = (c) => `<li ${c.vigente ? '' : 'data-no-vigente class="texto-peligro"'}
      data-criterio-legible>${esc(c.texto)}${c.vigente ? ''
      : ` <span class="badge badge-off" title="${esc(c.motivo || '')}">ya no existe</span>
        <span class="small">${esc(c.motivo || '')}</span>`}</li>`;
  return `<div class="small" data-detalle-de-paso>
    <ul style="margin:.2rem 0 .4rem">${d.criterios.length ? d.criterios.map(linea).join('')
      : '<li>Sin criterios: todo el universo.</li>'}${d.panel ? linea(d.panel) : ''}</ul>
    <div class="muted">${esc(MODO_DE_SELECCION[p.modo] || p.modo || '—')}
      ${p.semilla ? ` · semilla <span class="mono">${esc(p.semilla)}</span>` : ''}
      · pedidas ${p.pedidas ?? '—'} · entraron ${p.agregadas}</div>
    ${p.definicion ? `<button type="button" class="btn btn-outline btn-sm" style="margin-top:.4rem"
      data-revisar-consulta="${indice}">Revisar consulta</button>` : ''}
  </div>`;
}

async function convocar(encuestaId) {
  const ok = await confirmar({
    titulo: 'Convocar a todo el panel',
    cuerpo: `<div class="aviso"><h4>Gate de consentimiento</h4>
      <p>Solo entran a la convocatoria quienes tengan <strong>contacto / participación</strong>
      vigente. Quien no lo tenga queda afuera y se informa acá.</p></div>`,
    textoOk: 'Convocar', claseOk: 'btn-orange',
  });
  if (!ok) return;
  try {
    const resultado = await api.encuestas.convocar(encuestaId, { todoElPanel: true });
    mostrarResultado('Convocatoria', [
      ['Convocados nuevos', resultado.convocados_nuevos],
      ['Total habilitados', resultado.convocados_total],
      ['Sin consentimiento', resultado.sin_consentimiento.length, true],
      // R-LN.2 — se cuentan aparte: no es falta de consentimiento.
      ['En lista negra', resultado.en_lista_negra || 0, true],
    ], [
      resultado.sin_consentimiento.length
        ? `${resultado.sin_consentimiento.length} persona(s) quedaron fuera por no tener el
           consentimiento de contacto vigente.` : '',
      resultado.en_lista_negra
        ? `${resultado.en_lista_negra} persona(s) quedaron fuera por estar en la lista negra.` : '',
    ].filter(Boolean).join(' ') || null);
    await cargarParticipacion(encuestaId);
  } catch (error) {
    toast(error.message, 'err');
  }
}

/* R3.12.d — las tres causas se arreglan distinto, así que el informe las
   separa en vez de dar un número suelto. */
const MOTIVOS_SIN_MAPEAR = {
  formato_invalido: 'el valor no tiene el formato del tipo elegido (un id_persona, un celular)',
  no_encontrado: 'ese identificador no existe en la bóveda',
  sin_alias_para_ese_origen: 'esa plataforma no tiene registrado ese id',
  celular_compartido: 'ese celular lo tiene más de una persona: no se asigna a ninguna',
  identificador_invalido: 'el valor no tiene ninguna letra ni dígito («.....», «-----»): no identifica a nadie',
};

function resumirSinMapear(resultado) {
  const detalle = resultado.sin_mapear_detalle || [];
  if (!detalle.length) return 'sin detalle del motivo';
  const porMotivo = {};
  detalle.forEach((d) => { porMotivo[d.motivo] = (porMotivo[d.motivo] || 0) + 1; });
  return Object.entries(porMotivo)
    .sort((a, b) => b[1] - a[1])
    .map(([motivo, n]) => `${n} porque ${MOTIVOS_SIN_MAPEAR[motivo] || motivo}`)
    .join('; ');
}

/* «localidad (3), sexo (1)»: qué campos discreparon y cuántas veces. La
   lista completa puede ser larga y lo que hace falta para decidir si mirarla
   es saber de qué se trata. */
/* R-MAP.3 — «nivel_educativo: 3 valor(es) mapeados; sin mapear 99 (12
   personas)». Se nombra el valor y a cuánta gente afecta: sin el conteo, el
   aviso no alcanza para decidir si se corrige o se sigue. */
function resumirMapeo(porAtributo) {
  const conPendientes = (porAtributo || []).filter((a) => a.sin_mapear?.length);
  if (!conPendientes.length) return null;
  return conPendientes.map((a) => {
    const valores = a.sin_mapear.map(
      (v) => `${v.valor} (${v.personas} persona${v.personas === 1 ? '' : 's'})`);
    return `${a.atributo}: quedaron sin mapear ${valores.join(', ')}`;
  }).join('. ')
    + '. Esas personas no tienen ese atributo, pero el valor del archivo quedó '
    + 'guardado: se puede corregir el mapeo desde Configuración → Atributos '
    + 'demográficos y recalcular, sin volver a subir el archivo.';
}

function resumirDiscrepancias(discrepancias) {
  const porCampo = {};
  discrepancias.forEach((d) => { porCampo[d.campo] = (porCampo[d.campo] || 0) + 1; });
  return Object.entries(porCampo)
    .sort((a, b) => b[1] - a[1])
    .map(([campo, n]) => `${campo} (${n})`)
    .join(', ');
}

function mostrarResultado(titulo, filas, nota) {
  modal({
    titulo,
    cuerpo: `
      <div class="resultado">
        ${filas.map(([etiqueta, valor, alertar]) => `
          <div class="r ${alertar && valor ? 'alerta' : ''}">
            <div class="r-num">${esc(valor)}</div>
            <div class="r-label">${esc(etiqueta)}</div>
          </div>`).join('')}
      </div>
      ${nota ? `<div class="aviso"><p>${esc(nota)}</p></div>` : ''}`,
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
}

/* ── R3.12.a · Exportar la muestra ──────────────────────────────── */

/* R-ING.1 — mientras se prepara o se encola una carga, el modal entero
   queda inutilizable: el pie, la × del encabezado y **también el mapeo**.

   Sin esto, el usuario que no ve avance vuelve a apretar Ingestar —es lo
   razonable si parece que no pasó nada— y dispara una segunda carga encima
   de la primera. Y si el mapeo siguiera editable, lo que se ve al volver no
   sería lo que se mandó. La guarda de verdad está en la base (R-ING.2, un
   índice único por destino); esto es lo que hace que no haga falta llegar
   a ella.

   Recuerda qué controles ya estaban deshabilitados —el texto de una
   variable demográfica, por ejemplo— para no habilitarlos al soltar. */
function bloquearModal(caja) {
  const controles = $$('button, input, select, textarea', caja)
    .filter((c) => !c.disabled);
  controles.forEach((c) => { c.disabled = true; });
  caja.setAttribute('aria-busy', 'true');
  caja.classList.add('procesando-modal');
  return {
    soltar() {
      controles.forEach((c) => { c.disabled = false; });
      caja.removeAttribute('aria-busy');
      caja.classList.remove('procesando-modal');
    },
  };
}

/* R-ING.1 — el aviso de que el servidor está trabajando. Aparece en el
   momento del clic, antes de que el servidor conteste, arriba y junto al
   botón: con una lista larga de variables, quien apretó «Ingestar» está
   mirando el pie. Si tarda más de unos segundos lo dice, para que no
   parezca colgado. */
const SIGUE_PROCESANDO_MS = 8000;
/* D92 · R-CAN-C.5 — cerrar no es cancelar. El mismo texto que devuelve el
   servidor en `aviso_cerrar` (`diferida.AVISO_CERRAR_NO_DETIENE`). */
const AVISO_CERRAR = 'El procesamiento sigue en el servidor aunque cierres esta '
  + 'ventana. Para frenarlo, usá «Detener ingesta».';
const PREPARANDO = 'Preparando la carga…';
const NOTA_PREPARANDO = 'Puede tardar unos segundos con bases grandes. '
  + 'No cierres esta ventana.';
const SIGUE_PROCESANDO = 'Sigue procesando…';
const NOTA_SIGUE_PROCESANDO = 'Con bases grandes la preparación puede tardar '
  + 'varios minutos: se leen las filas y se resuelve a cada persona. '
  + 'No cierres esta ventana.';

function indicarProcesando(destinos, titulo = PREPARANDO, nota = NOTA_PREPARANDO) {
  const html = `<div class="procesando" role="status" aria-live="polite">
      <span class="spinner spinner-sm"></span>
      <div class="procesando-texto">
        <strong class="procesando-titulo">${esc(titulo)}</strong>
        <div class="small procesando-nota">${esc(nota)}</div>
      </div>
      <span class="procesando-tiempo"></span>
    </div>`;
  destinos.forEach((d) => { d.innerHTML = html; });
  const desde = Date.now();
  const reloj = setInterval(() => {
    const ms = Date.now() - desde;
    destinos.forEach((d) => {
      const tiempo = $('.procesando-tiempo', d);
      if (!tiempo) return;
      tiempo.textContent = `${Math.floor(ms / 1000)} s`;
      if (ms >= SIGUE_PROCESANDO_MS) {
        $('.procesando-titulo', d).textContent = SIGUE_PROCESANDO;
        $('.procesando-nota', d).textContent = NOTA_SIGUE_PROCESANDO;
      }
    });
  }, 1000);
  return {
    quitar() {
      clearInterval(reloj);
      destinos.forEach((d) => { if ($('.procesando', d)) d.innerHTML = ''; });
    },
  };
}

function descargarCsv(nombre, contenido) {
  const blob = new Blob([contenido], { type: 'text/csv;charset=utf-8' });
  const enlace = document.createElement('a');
  enlace.href = URL.createObjectURL(blob);
  enlace.download = nombre || 'muestra.csv';
  enlace.click();
  URL.revokeObjectURL(enlace.href);
}


/* El identificador del sistema viaja al campo en vez de adivinarlo a la
   vuelta: se precarga `id_persona` como variable oculta en el instrumento y
   vuelve en el archivo. El archivo seudónimo es el camino normal; el que
   lleva contacto es una reidentificación y se trata como tal. */
function exportarMuestra(encuestaId) {
  modal({
    titulo: 'Exportar la muestra para el campo',
    cuerpo: `
      <div id="muestra-alerta"></div>
      <div class="aviso">
        <h4>Para qué sirve</h4>
        <p>El archivo trae el <code>id_persona</code> de cada convocado.
        Precargalo como <strong>variable oculta</strong> en el instrumento y
        pedile a la plataforma que lo devuelva en el export: al ingestar,
        declarás que la columna trae el <strong>id_persona</strong> y el
        mapeo es directo.</p>
        <p>Resuelve el problema de fondo: las plataformas suelen generar ids
        nuevos en cada estudio, y entonces ninguna fila mapea.</p>
      </div>
      <div class="form-group">
        <label class="check">
          <input type="checkbox" id="muestra-contacto" />
          Incluir datos de contacto (nombre, documento, correo, celular)
        </label>
        <div class="field-hint">Solo si el equipo de campo necesita llamar o
        mandar el link. Es una <strong>reidentificación</strong>: queda
        registrada con tu usuario, igual que en una consulta.</div>
      </div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Exportar', clase: 'btn-orange', onClick: async (caja) => {
          const conContacto = $('#muestra-contacto', caja).checked;
          try {
            const muestra = await api.encuestas.muestra(encuestaId, conContacto);
            if (!muestra.personas) {
              $('#muestra-alerta', caja).innerHTML = alerta(
                'Esta ola todavía no tiene a nadie convocado: no hay muestra que exportar.');
              return;
            }
            descargarCsv(muestra.nombre_archivo, muestra.csv);
            cerrarModal();
            toast(`Muestra de ${muestra.personas} persona(s) exportada.`, 'ok');
          } catch (error) {
            $('#muestra-alerta', caja).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
}

/* ── Ingesta ────────────────────────────────────────────────────── */

const MB = 1024 * 1024;
const enMb = (bytes) => `${(bytes / MB).toFixed(1)} MB`;

/* Pasa el archivo a base64 sin congelar la pantalla.

   El bucle manual sobre el `Uint8Array` corría entero en el hilo principal:
   con un export de varios MB la interfaz quedaba trabada justo mientras se
   suponía que mostraba avance. `readAsDataURL` lo hace el navegador, fuera
   del hilo, y además informa progreso. */
function leerBase64(archivo, alLeer) {
  return new Promise((resolver, rechazar) => {
    const lector = new FileReader();
    lector.onprogress = (evento) => {
      if (evento.lengthComputable) alLeer?.(evento.loaded / evento.total);
    };
    lector.onload = () => {
      alLeer?.(1);
      // data:<tipo>;base64,XXXX — el base64 arranca después de la coma.
      const texto = String(lector.result);
      resolver(texto.slice(texto.indexOf(',') + 1));
    };
    lector.onerror = () => rechazar(new Error('no se pudo leer el archivo del disco'));
    lector.readAsDataURL(archivo);
  });
}

/* Panel de avance de una subida.

   Tres fases, y solo dos tienen porcentaje real: leer el archivo y subirlo.
   Cuánto le falta al servidor para terminar de parsear el `.sav` no hay
   forma de saberlo, así que esa fase muestra el tiempo transcurrido. Es la
   cifra que importa: lo que el usuario necesita distinguir es «tarda» de
   «se colgó». */
function panelDeAvance(destino, archivo) {
  destino.innerHTML = `
    <div class="avance">
      <div class="avance-cab">
        <span class="avance-texto">Preparando…</span>
        <span class="avance-cifra"></span>
      </div>
      <div class="barra"><span style="width:0%"></span></div>
      <div class="avance-pie">${esc(archivo.name)}${archivo.size ? ` · ${enMb(archivo.size)}` : ''}</div>
    </div>`;
  const texto = $('.avance-texto', destino);
  const cifra = $('.avance-cifra', destino);
  const barra = $('.barra span', destino);
  const caja = $('.avance', destino);
  let reloj = null;

  const detener = () => { clearInterval(reloj); reloj = null; };

  return {
    /* Fase con porcentaje: la barra avanza y la cifra lo dice. */
    medido(nombre, fraccion) {
      detener();
      caja.classList.remove('indeterminado');
      const pct = Math.max(0, Math.min(100, Math.round(fraccion * 100)));
      texto.textContent = nombre;
      cifra.textContent = `${pct}%`;
      barra.style.width = `${pct}%`;
    },
    /* Fase sin porcentaje: barra en movimiento y cronómetro. */
    abierto(nombre, nota) {
      if (reloj) return;
      caja.classList.add('indeterminado');
      barra.style.width = '100%';
      texto.textContent = nombre;
      const desde = Date.now();
      const tic = () => {
        const ms = Date.now() - desde;
        const s = Math.round(ms / 1000);
        cifra.textContent = s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
        // R-ING.1 — pasado un rato lo dice, para que no parezca colgado.
        if (ms >= SIGUE_PROCESANDO_MS) {
          texto.textContent = `${nombre} ${SIGUE_PROCESANDO.toLowerCase()}`;
          $('.avance-pie', destino).textContent = NOTA_SIGUE_PROCESANDO;
        }
      };
      tic();
      reloj = setInterval(tic, 1000);
      if (nota) $('.avance-pie', destino).textContent = nota;
    },
    cerrar() { detener(); },
  };
}


/* Parser de CSV mínimo, con comillas dobles. El export de campo suele ser
   .xlsx; para eso se carga SheetJS bajo demanda. */
function parsearCSV(texto) {
  const filas = [];
  let campo = '';
  let fila = [];
  let enComillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (enComillas) {
      if (c === '"') {
        if (texto[i + 1] === '"') { campo += '"'; i++; } else enComillas = false;
      } else campo += c;
    } else if (c === '"') enComillas = true;
    else if (c === ',' || c === ';' || c === '\t') { fila.push(campo); campo = ''; }
    else if (c === '\n') { fila.push(campo); filas.push(fila); fila = []; campo = ''; }
    else if (c !== '\r') campo += c;
  }
  if (campo || fila.length) { fila.push(campo); filas.push(fila); }
  return filas.filter((f) => f.some((v) => String(v).trim() !== ''));
}

function aObjetos(matriz) {
  if (!matriz.length) return { encabezados: [], filas: [] };
  // Dos columnas con el mismo encabezado son dos columnas: con un solo nombre,
  // la segunda pisaría a la primera sin que nadie se entere.
  const vistos = new Set();
  const encabezados = matriz[0].map((h) => {
    const base = String(h).trim();
    let nombre = base;
    for (let n = 2; base && vistos.has(nombre); n += 1) nombre = `${base} (${n})`;
    vistos.add(nombre);
    return nombre;
  });
  const filas = matriz.slice(1).map((valores) => {
    const objeto = {};
    encabezados.forEach((h, i) => { if (h) objeto[h] = valores[i]; });
    return objeto;
  });
  return { encabezados: encabezados.filter(Boolean), filas };
}

async function leerArchivo(archivo) {
  if (/\.(xlsx|xls)$/i.test(archivo.name)) {
    const { read, utils } = await import('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm');
    const libro = read(await archivo.arrayBuffer(), { type: 'array' });
    const hoja = libro.Sheets[libro.SheetNames[0]];
    return aObjetos(utils.sheet_to_json(hoja, { header: 1, raw: false, defval: '' }));
  }
  return aObjetos(parsearCSV(await archivo.text()));
}

/* Qué datos patronímicos puede traer un .sav, con el patrón que se usa para
   sugerir la variable. Van a la bóveda y solo a la bóveda. */
/* Addendum de R3.9 — a qué campo de la bóveda puede apuntar una variable
   marcada como demográfica. Es la misma lista del backend
   (`sav.CAMPOS_DEMOGRAFICOS`); el orden es el de la ficha del panelista.

   Los patronímicos dejaron de ser un bloque aparte del modo «crear
   individuos»: son un subconjunto de este marcado, y el marcado vale para
   los dos modos. */
/* Los campos de `persona`: patronímicos y de contacto. Coincide con
   `sav.CAMPOS_DEMOGRAFICOS`. */
const CAMPOS_DE_PERSONA = [
  ['nombre', 'Nombre'],
  ['documento', 'Documento'],
  ['email', 'Correo'],
  ['celular', 'Celular'],
  ['fecha_nacimiento', 'Fecha de nacimiento'],
  ['contacto', 'Contacto preferido'],
];

/* R3.14 — y los atributos del catálogo, que es donde viven ahora los
   segmentadores: sexo, localidad, tramo etario, edad y cualquiera que un
   admin haya definido. La lista la trae el servidor: si estuviera escrita
   acá, definir un atributo nuevo no alcanzaría para poder cargarlo, que es
   justamente lo que este requisito resuelve. */
let catalogoDeAtributos = [];
const DEMOGRAFICOS = () => [
  ...CAMPOS_DE_PERSONA,
  ...catalogo.activos(catalogoDeAtributos).map((a) => [
    a.clave, a.es_especial ? `${a.etiqueta} · especial` : a.etiqueta,
  ]),
];

/* Marcar sin campo: se excluye del store semántico y no se guarda. Es para
   las demográficas que la bóveda no modela —`EDAD` es el caso: la bóveda
   guarda fecha de nacimiento y deriva el tramo—. Tiene que coincidir con
   `sav.SOLO_EXCLUIR`. */
const SOLO_EXCLUIR = '(no guardar)';

/* Un encabezado de Excel que pide un dato de la persona. Con el texto ya
   propuesto, confirmar sin mirar lo embebería. Los correos, teléfonos y
   cédulas los detecta el servidor por sus valores (`calidad_dato`); esto
   cubre lo que un patrón de valores no ve. Es un indicio y no bloquea. */
const PARECE_PERSONAL = /\bapellidos?\b|nombre completo|\bsu (nombre|direcci[oó]n)\b|\bdomicilio\b|fecha de nacimiento/i;

/* Cuántas filas nombra un aviso. Con más, dice cuántas faltan nombrar: todas
   quedan marcadas en la lista. */
const MAX_FILAS_NOMBRADAS = 20;
const nombrarFilas = (nombres) => nombres.slice(0, MAX_FILAS_NOMBRADAS).join(', ')
  + (nombres.length > MAX_FILAS_NOMBRADAS
    ? ` y ${nombres.length - MAX_FILAS_NOMBRADAS} más` : '');

/* Las opciones de una cerrada se escriben "1=Fernet; 2=Whisky". */
function parsearOpciones(texto) {
  if (!texto) return null;
  const opciones = {};
  texto.split(/[;\n]/).forEach((par) => {
    const [codigo, ...resto] = par.split('=');
    if (codigo && resto.length) opciones[codigo.trim()] = resto.join('=').trim();
  });
  return Object.keys(opciones).length ? opciones : null;
}

/* R3.13 — la misma pantalla sirve para los dos destinos.

   `destino` es `{tipo, id, nombre, panel_id?}`:

   - `encuesta`: la ingesta de siempre. Incorpora al panel de la encuesta y
     registra la participación (R3.9.a/b), y la finalidad obligatoria del
     alta es el contacto.
   - `carga`: R3.13. **No** crea membresía ni participación —esa gente no es
     panelista— y la finalidad obligatoria es el uso semántico, que es la
     base de lo único que se va a hacer con esos datos.

   Todo lo demás —mapeo de variables, marcado de demográficos, tipo de
   identificador, dedup, guardrail de PII— es idéntico, y por eso es la misma
   pantalla y no una nueva que haya que aprender. */
/* D81 — toda ingesta es una carga de una encuesta, y este es su único modal:
   el de la sección Panelistas y el de Encuestas. Lo que cambia según el
   estudio es el texto (una encuesta de panel suma a sus respondentes al
   panel; una independiente, no) y lo decide el servidor. */
export function abrirCargaDePanelistas(carga, alTerminar, actor = null, inicial = {}) {
  return abrirIngesta(
    { tipo: 'carga', id: carga.id, nombre: carga.encuesta || carga.nombre,
      carga: carga.nombre, encuesta_id: carga.encuesta_id,
      encuesta_tipo: carga.encuesta_tipo || 'independiente', actor,
      // D92 — una carga provisoria se borra si se cancela antes de confirmar.
      provisoria: Boolean(carga.provisoria),
      // R-WA.6 (D98) — un archivo que ya viene armado (las respuestas de
      // WhatsApp como `.sav`) y el aviso que lo acompaña.
      archivoInicial: inicial.archivo || null, avisoInicial: inicial.aviso || null },
    alTerminar);
}

function abrirIngesta(destino, alTerminar) {
  // Desde D81 el destino es siempre una carga. `esCarga` queda por claridad
  // en los textos; `dePanel` dice si sus respondentes se suman a un panel.
  const esCarga = true;
  const dePanel = destino.encuesta_tipo === 'panel';
  const encuesta = destino;
  // R-EU.3 / R-EU.4 — lo que la revisión le hace decidir al analista.
  let confirmarRepetido = false;
  let excluirNoConvocados = false;
  let datosArchivo = { encabezados: [], filas: [] };
  /* R-TEM.2 — las temáticas que el analista dejó en la revisión, y para qué
     preguntas se pidió la propuesta. Volver a corregir y revisar de nuevo
     no vuelve a llamar a Claude si las preguntas no cambiaron: se conserva
     lo que el analista ya editó. */
  let tematicasElegidas = null;
  let firmaDeLaPropuesta = null;
  // R-TEM.13 — lo que se guarda al confirmar: las vigentes del editor. Las
  // retiradas por una variable marcada como demográfica se conservan en
  // `tematicasElegidas` para volver si se desmarca, pero no se guardan.
  let tematicasAGuardar = null;
  let corriendo = false;
  // R-CTL.4 — el tipo de identificador que propone el servidor para cada
  // variable de un `.sav` (sus valores tienen forma de id_persona).
  let sugeridosDelSav = {};
  // R-CAN.1 (D88) — los canales aceptados que se declaran al cargar. Solo
  // los ofrece a quien gestiona canales: la ruta lo exige igual.
  const conCanales = canales.puedeDeclarar(destino.actor || contexto.actor);
  let declaracionDeCanales = null;
  /* D93 · R-MIX.4 — la evidencia de consentimiento (y los canales) se piden
     solo si la revisión encontró personas nuevas para crear. */
  let requiereAlta = false;
  /* D92 · R-CAN-C.2 — cancelar o cerrar el modal antes de confirmar borra
     la carga provisoria (y su encuesta automática). Confirmar la conserva. */
  let confirmada = false;

  const caja = modal({
    titulo: `${dePanel ? 'Ingestar respuestas' : 'Cargar panelistas'} — ${encuesta.nombre}`,
    ancho: '720px',
    alCerrar: () => {
      if (confirmada || !destino.provisoria) return;
      // Seguro de repetir: si ya no existe, el servidor no falla.
      api.cargas.cancelar(destino.id).catch(() => {});
    },
    cuerpo: `
      <div id="ing-alerta"></div>
      <div id="ing-revision" class="hidden"></div>
      <div id="ing-formulario">
      ${destino.carga && destino.carga !== encuesta.nombre ? `<p class="small muted">Carga
        <strong>${esc(destino.carga)}</strong> de la encuesta. Los datos del estudio ya están
        en la encuesta: acá va solo el archivo.</p>` : ''}
      ${dePanel ? `
      <div class="aviso">
        <h4>Quienes respondan quedan en el panel de la encuesta</h4>
        <p>Cada persona del archivo queda registrada como que <strong>respondió</strong>
        la encuesta; quien no estaba convocado se marca «no convocado» y la revisión
        lo muestra antes de confirmar.</p>
      </div>` : `
      <div class="aviso destacado">
        <h4>Esta gente no queda en ningún panel</h4>
        <p>Los individuos de esta carga <strong>no se incorporan a ningún
        panel</strong>: no generan membresía, no entran en la composición, la
        brecha ni el muestreo de ningún panel. Quedan registrados como que
        respondieron este estudio.</p>
        <p>Sus respuestas sí quedan consultables por concepto, y sus
        demográficos permiten filtrarlos. Si después se decide sumar a alguno
        de ellos a un panel, se hace desde el resultado de una consulta, sin
        volver a cargar nada.</p>
      </div>`}
      <div class="aviso">
        <h4>Qué cruza al store semántico</h4>
        <p>Solo el <code>id_persona</code>, el <code>ref_estudio</code>, el texto de la
        respuesta y su embedding. El id de la plataforma de campo se traduce a
        <code>id_persona</code> <strong>en la bóveda</strong>; ninguna PII sale de acá.</p>
        <p>Se ingesta únicamente a quien tenga <strong>uso semántico</strong> vigente.</p>
      </div>

      <div class="form-group" style="margin-top:1.25rem">
        <label>1 · Archivo de respuestas (formato ancho)</label>
        <div class="dropzone" id="dz">
          <span class="dz-icon">📄</span>
          <span class="dz-texto">Elegí el .sav, .xlsx o .csv del export de campo</span>
          <span class="dz-hint">Una fila por individuo, una columna por pregunta.
            Con un <strong>.sav</strong> de SPSS, los textos de las preguntas y las
            etiquetas de respuesta se precargan solas desde el archivo. Con un
            <strong>.xlsx</strong> o <strong>.csv</strong>, un encabezado largo se
            propone como texto de su pregunta.</span>
        </div>
        <input type="file" id="archivo" accept=".sav,.xlsx,.xls,.csv,.tsv,.txt" class="hidden" />
        <div id="resumen-archivo" class="field-hint"></div>
      </div>

      <div class="form-group">
        <label>2 · Columna que identifica al respondente</label>
        <div class="grid-2">
          <select class="fselect" name="columna_id" id="columna-id" disabled>
            <option value="">Cargá primero el archivo</option>
          </select>
          <select class="fselect" id="tipo-identificador">
            <option value="alias">Trae el id de la plataforma de campo</option>
            <option value="id_persona">Trae el id_persona del sistema (precargado)</option>
            <option value="documento">Trae el documento</option>
            <option value="email">Trae el correo</option>
            <option value="celular">Trae el celular</option>
          </select>
        </div>
        <div class="field-hint" id="hint-identificador"></div>
        <div class="form-group" style="margin:.6rem 0 0">
          <label class="small">ID de respuesta de la plataforma (opcional)</label>
          <select class="fselect" id="columna-respuesta" disabled>
            <option value="">— no declarar —</option>
          </select>
          <div class="field-hint">Si el export trae el identificador de cada respuesta
            (en Alchemer, el «Response ID»), declararlo hace que una persona nueva de
            esta carga se reconozca en la siguiente aunque no tenga correo ni celular.</div>
        </div>
        <div class="field-hint" id="hint-mixta">Toda carga es <strong>mixta</strong>:
          cada fila se busca por esta columna; si viene vacía o no se encuentra, por el
          ID de respuesta y por correo o celular; si no, es una persona nueva. Un
          id_persona que no existe es un enlace roto: no crea a nadie. La revisión
          dice cuántas son existentes y cuántas nuevas.</div>
      </div>

      <!-- Fase 8 — lo que el sistema detectó sobre la calidad del texto que
           se va a embeber. Son propuestas: ninguna se aplica sola. -->
      <div id="bloque-calidad" class="form-group hidden">
        <label>Calidad del dato · lo que se detectó en el archivo</label>
        <div class="field-hint" style="margin:-0.3rem 0 0.6rem">
          Son <strong>propuestas</strong>: ninguna se aplica sola. Elegí las
          que correspondan; debajo de cada variable, la vista previa muestra
          cómo va a quedar el texto que se embebe, y el texto original se
          conserva para poder volver.
        </div>
        <div id="calidad-panel"></div>
        <details style="margin-top:0.5rem">
          <summary class="small">Qué valores cuentan como «no respuesta»</summary>
          <div class="toolbar" style="margin-top:0.4rem">
            <input type="text" class="finput" id="valores-nr" style="flex:1 1 auto" />
            <button class="btn btn-outline btn-sm" id="redetectar">Volver a detectar</button>
          </div>
          <div class="field-hint">Separados por coma. Los códigos (98, 99) solo
            cuentan en variables con etiquetas: en una numérica, 99 puede ser
            una edad.</div>
        </details>
      </div>

      <div class="form-group">
        <label>3 · Variables del archivo</label>
        <div class="field-hint" style="margin:-0.3rem 0 0.6rem">
          La última columna dice qué es cada variable. Las marcadas como
          <strong>demográficas no se ingestan al store semántico</strong>: su
          valor va a la ficha del panelista, en la bóveda. Es la decisión que
          evita duplicar segmentadores del lado que se quiere mantener limpio.
        </div>
        <div id="preguntas"></div>
        <button class="btn btn-outline btn-sm" id="add-pregunta" style="margin-top:0.6rem">+ Agregar pregunta</button>
      </div>

      <!-- D93 · R-MIX.4 — ya no se pregunta si los panelistas existen: el
           sistema lo decide fila por fila. La base legal del alta se pide
           solo cuando la revisión encontró personas nuevas para crear, y se
           aplica solo a ellas. -->
      <div id="bloque-alta" class="hidden">
        <div class="form-group">
          <label>4 · Personas nuevas: base legal del alta</label>
          <div class="field-hint">La revisión encontró personas nuevas para crear. Esta
            evidencia se aplica <strong>solo a ellas</strong>: a quien ya existe no se le
            registra nada.</div>
        </div>

        <div id="alta-sav">
          <div class="aviso">
            <h4>Base legal del alta</h4>
            <p>Para crear personas desde el archivo hay que indicar
            <strong>qué variable evidencia el consentimiento y qué valor cuenta
            como afirmativo</strong>, para las dos finalidades. Puede ser la
            misma variable.</p>
            ${esCarga ? `
            <p>En una carga sin panel la finalidad obligatoria es el
            <strong>uso semántico</strong>: es la base de lo único que se va a
            hacer con estos datos. Quien no la evidencie <strong>no se
            crea</strong>. El consentimiento de contacto es opcional acá; quien
            no lo evidencie se crea igual, pero nunca va a poder ser
            convocado.</p>` : `
            <p>Quien no evidencie el consentimiento de contacto
            <strong>no se crea</strong>: sus respuestas no se van a poder
            vincular a nadie.</p>`}
          </div>

          <div class="field-hint" style="margin-bottom:1rem">
            Los datos patronímicos salen del marcado de la lista de variables
            de arriba: la que esté marcada como <strong>Nombre</strong>,
            <strong>Documento</strong> o <strong>Correo</strong> es la que
            identifica a la persona. Hace falta al menos una de las tres.
          </div>

          <div class="form-group">
            <label>Consentimiento de contacto y participación</label>
            <div class="grid-3">
              <select class="fselect" id="cons-contacto-var"></select>
              <input type="text" class="finput" id="cons-contacto-valor" placeholder="Valor afirmativo (1, Sí…)" />
              <div id="caja-version-contacto"></div>
            </div>
          </div>

          <label class="check" style="margin:0.2rem 0 0.8rem">
            <input type="checkbox" id="cons-misma" checked />
            La misma variable y el mismo valor cubren el uso semántico
          </label>

          <div class="form-group hidden" id="grupo-cons-semantico">
            <label>Consentimiento de uso semántico</label>
            <div class="grid-3">
              <select class="fselect" id="cons-semantico-var"></select>
              <input type="text" class="finput" id="cons-semantico-valor" placeholder="Valor afirmativo" />
              <div id="caja-version-semantico"></div>
            </div>
          </div>
        </div>
      </div>
      ${conCanales ? `<div id="bloque-canales" class="hidden">${canales.bloque({
        titulo: '5 · Canales aceptados por las personas nuevas (opcional)' })}</div>` : ''}
      </div>`,
    acciones: [
      // D92 — cerrar el modal sin confirmar borra la carga provisoria
      // (`alCerrar`).
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      // Ninguna acción sin respuesta visible: si `correr` revienta por algo
      // que nadie previó, el motivo aparece junto al botón y no queda como
      // «uncaught in promise» en una consola que nadie mira.
      // R-ING.1 — y una sola vez: entre el clic y el bloqueo del modal hay
      // validaciones y quizá una confirmación, y un segundo clic ahí
      // arrancaría otra corrida.
      { texto: 'Ingestar', clase: 'btn-orange',
        onClick: () => {
          if (corriendo) return;
          corriendo = true;
          correr().catch((error) => avisarEnIngesta(alerta(
            `No se pudo continuar: ${error.message}`)))
            .finally(() => { corriendo = false; });
        } },
    ],
  });

  /* El aviso junto al botón. El de arriba del modal sigue —es donde va la
     barra de avance—, pero con una lista larga de variables quien aprieta
     «Ingestar» está mirando el pie: un motivo escrito solo arriba se ve
     como un botón que no hace nada (BUG_validacion_dedup_bloquea §4). */
  const pie$ = $('.modal-foot', caja);
  if (conCanales) {
    canales.activar($('#bloque-canales', caja)).then((d) => { declaracionDeCanales = d; });
  }
  const alertaPie$ = document.createElement('div');
  alertaPie$.id = 'ing-alerta-pie';
  alertaPie$.className = 'alerta-pie';
  pie$.prepend(alertaPie$);

  /* Editor de preguntas. */
  const preguntas$ = $('#preguntas', caja);
  const TIPOS = ['cerrada', 'abierta', 'escala', 'numerica'];

  /* ── Qué es cada fila para la ingesta ──────────────────────────────

     Una fila es una pregunta del estudio, o no lo es: porque está marcada
     como demográfica (o «no guardar») o porque es la columna que identifica
     a la fila. Solo una pregunta se embebe, necesita texto y viaja con su
     código; el resto se nombra por su columna. */
  const filasDeVariables = () => $$('.pregunta-fila', preguntas$);
  const codigoDe = (fila) => fila.querySelector('.p-codigo').value.trim();
  const textoDe = (fila) => fila.querySelector('.p-texto').value.trim();
  const rolDe = (fila) => fila.querySelector('.p-rol').value;
  /* Con un `.sav`, y en una fila agregada a mano, la columna es el código. */
  const columnaDe = (fila) => fila.dataset.columna || codigoDe(fila);
  /* La del respondente y la del ID de respuesta, si se declaró. */
  const identificadoras = () => ['#columna-id', '#columna-respuesta']
    .map((id) => $(id, caja).value).filter(Boolean);
  const identifica = (columna) => identificadoras().includes(columna);
  const esPregunta = (fila) => !rolDe(fila) && !identifica(columnaDe(fila));
  /* Una fila agregada a mano y sin tocar no es de ninguna columna. */
  const enBlanco = (fila) => !fila.dataset.codigoInicial && !codigoDe(fila)
    && !textoDe(fila) && !rolDe(fila);
  const faltaTexto = (fila) => esPregunta(fila) && !enBlanco(fila) && !textoDe(fila);
  const faltaCodigo = (fila) => !enBlanco(fila)
    && !(esPregunta(fila) ? codigoDe(fila) : columnaDe(fila));

  /* Lo que falta se marca recién cuando se intentó ingestar: un Excel nace
     con los textos vacíos, y una lista entera en rojo antes de empezar no
     señala nada. */
  let exigirCompletas = false;

  const opcionesDeRol = (rol) => [
    ['', 'Pregunta del estudio'],
    ...DEMOGRAFICOS().map(([campo, etiqueta]) => [campo, `Demográfica · ${etiqueta}`]),
    [SOLO_EXCLUIR, 'Demográfica · no guardar'],
  ].map(([valor, etiqueta]) =>
    `<option value="${esc(valor)}" ${valor === (rol || '') ? 'selected' : ''}>${esc(etiqueta)}</option>`
  ).join('');

  /* El catálogo llega del servidor, así que el modal se pinta primero y los
     desplegables de rol se repintan cuando llega. Es lo único que depende de
     él, y esperarlo antes de abrir dejaría la pantalla en blanco por una
     lista de opciones. */
  catalogo.cargar().then((items) => {
    catalogoDeAtributos = items;
    $$('.pregunta-fila .p-rol', caja).forEach((select) => {
      const elegido = select.value;
      select.innerHTML = opcionesDeRol(elegido);
      select.value = elegido;
    });
  });

  const textoDeOpciones = (opciones) => (opciones
    ? Object.entries(opciones).map(([c, e]) => `${c}=${e}`).join('; ') : '');

  /* Fase 8 — además de lo que se ve, cada fila guarda tres cosas: el texto
     y las etiquetas **originales** del archivo (para poder volver y para que
     la ingesta las conserve), las decisiones de normalización elegidas, y
     una muestra de valores reales para la vista previa.

     Y de dónde salió: `columna` es la del `.csv` o `.xlsx` (el código se
     puede editar, la columna no cambia) y `codigoInicial`, el código con el
     que se pidió el diagnóstico de calidad. */
  const filaPregunta = (codigo = '', texto = '', tipo = 'cerrada',
                        opciones = null, rol = '', valores = null, extra = {}) => `
    <div class="pregunta-fila" data-tenia-etiquetas="${opciones ? '1' : '0'}"
         data-valores="${esc(JSON.stringify(valores || []))}"
         data-norm="{}"
         data-texto-original="${esc(extra.textoOriginal || '')}"
         data-opciones-originales="${esc(JSON.stringify(opciones || null))}"
         data-columna="${esc(extra.columna || '')}"
         data-codigo-inicial="${esc(codigo)}"
         data-muestra="${esc(JSON.stringify(extra.muestra || []))}">
      <input type="text" class="p-codigo" placeholder="P1" value="${esc(codigo)}" />
      <input type="text" class="p-texto" placeholder="Texto de la pregunta" value="${esc(texto)}" />
      <select class="fselect p-tipo">
        ${TIPOS.map((valor) => `<option value="${valor}" ${valor === tipo ? 'selected' : ''}>
          ${valor === 'numerica' ? 'numérica' : valor}</option>`).join('')}
      </select>
      <input type="text" class="p-opciones" placeholder="1=Fernet; 2=Whisky"
             value="${esc(textoDeOpciones(opciones))}" />
      <select class="fselect p-rol" title="Qué es esta variable">${opcionesDeRol(rol)}</select>
      <button class="modal-close p-quitar" title="Quitar">×</button>
    </div>`;

  /* ── R-MAP.1 · Qué significa cada código del archivo ────────────────

     Marcar «esta variable es nivel educativo» no alcanza: el archivo trae
     `1, 2, 3` y el atributo tiene categorías `primaria, secundaria,
     terciaria`. Sin decir cuál es cuál, el dato entra crudo o no entra.

     Va como desplegable y no como texto libre —que es como se cargan las
     opciones de una pregunta cerrada— porque el destino es un vocabulario
     cerrado: el desplegable impide inventar una categoría y deja a la vista
     cuáles quedaron sin asignar. */

  const SIN_MAPEAR = '';

  /* Los valores a mapear de una fila: los del archivo —los de un `.sav` los
     cuenta el servidor; los de un `.csv` o `.xlsx`, `calidad.valoresDeFilas`—
     y si no hay, los códigos que alguien haya escrito en «1=Fernet; 2=Whisky». */
  function valoresDeLaFila(fila) {
    let delArchivo = [];
    try { delArchivo = JSON.parse(fila.dataset.valores || '[]'); } catch { /* vacío */ }
    // El análisis los manda como `{valor, filas}`; cuando la fila se cargó a
    // mano solo están los códigos de «1=Fernet», sin conteo.
    if (delArchivo.length) {
      return delArchivo.map((v) => (typeof v === 'string'
        ? { valor: v, filas: null } : v));
    }
    return Object.keys(parsearOpciones(fila.querySelector('.p-opciones').value) || {})
      .map((v) => ({ valor: v, filas: null }));
  }

  /* Las etiquetas que el archivo le puso a cada código, para mostrarlas al
     lado del valor: mapear «1» a ciegas es adivinar; mapear «1 · Primaria»
     es confirmar. */
  const etiquetasDeLaFila = (fila) =>
    parsearOpciones(fila.querySelector('.p-opciones').value) || {};

  const bloqueDeMapeo = (fila) => preguntas$.querySelector(
    `.p-mapeo[data-de="${CSS.escape(fila.dataset.clave || '')}"]`);

  /* El atributo categórico que tiene marcado la fila, o `undefined`. */
  const categoricoDeLaFila = (fila) => catalogoDeAtributos.find(
    (a) => a.clave === fila.querySelector('.p-rol').value && a.tipo === 'categorico');

  /* Lo que alguien eligió a mano en el bloque, «no mapear» incluido. */
  const elegidosAMano = (fila) => Object.fromEntries(
    [...(bloqueDeMapeo(fila)?.querySelectorAll('.m-cat[data-a-mano]') || [])]
      .map((s) => [s.dataset.valor, s.value]));

  function pintarMapeo(fila, atributo, propuesta, categorias, aMano = {}) {
    bloqueDeMapeo(fila)?.remove();

    const etiquetas = etiquetasDeLaFila(fila);
    const valores = valoresDeLaFila(fila);
    if (!valores.length) return;

    const elegidoAMano = (valor) => Object.hasOwn(aMano, valor);
    const opciones = (elegida) => [
      `<option value="" ${!elegida ? 'selected' : ''}>— no mapear —</option>`,
      ...categorias.map((c) => `<option value="${esc(c.clave)}" ${
        c.clave === elegida ? 'selected' : ''}>${esc(c.etiqueta || c.clave)}</option>`),
    ].join('');

    const bloque = document.createElement('div');
    bloque.className = 'p-mapeo';
    bloque.dataset.de = fila.dataset.clave || '';
    bloque.innerHTML = `
      <div class="p-mapeo-titulo">Qué significa cada valor de
        <strong>${esc(fila.querySelector('.p-codigo').value)}</strong>
        en «${esc(atributo)}»</div>
      <div class="p-mapeo-valores">
        ${valores.map(({ valor, filas }) => `
          <label class="p-mapeo-valor">
            <span class="p-mapeo-crudo">${esc(valor)}${
              etiquetas[valor] ? ` · ${esc(etiquetas[valor])}` : ''}${
              filas ? ` <em>(${filas})</em>` : ''}</span>
            <select class="fselect m-cat" data-valor="${esc(valor)}"
                    data-filas="${filas == null ? '' : filas}"${
              elegidoAMano(valor) ? ' data-a-mano' : ''}>${
              opciones((elegidoAMano(valor) ? aMano[valor] : propuesta[valor])
                || SIN_MAPEAR)}</select>
          </label>`).join('')}
      </div>
      <div class="p-mapeo-pendiente"></div>`;
    fila.after(bloque);
    bloque.querySelectorAll('.m-cat').forEach((sel) => {
      sel.onchange = () => {
        sel.dataset.aMano = '';
        avisarDePendientes(bloque);
      };
    });
    avisarDePendientes(bloque);
  }

  function avisarDePendientes(bloque) {
    const pendientes = [...bloque.querySelectorAll('.m-cat')]
      .filter((s) => !s.value)
      .map((s) => s.dataset.valor);
    const nota = bloque.querySelector('.p-mapeo-pendiente');
    nota.textContent = pendientes.length
      ? `Sin mapear: ${pendientes.join(', ')}. Esas personas quedan sin el `
        + 'atributo; puede estar bien si son códigos de no respuesta.'
      : '';
    nota.classList.toggle('hay-pendientes', Boolean(pendientes.length));
  }

  /* Pide la sugerencia y repinta.

     Al cambiar el atributo, lo elegido antes ya no aplica: las categorías
     son otras. Al editar las opciones (`editando`) el atributo es el mismo:
     se conserva lo elegido a mano y se espera a que se deje de escribir.

     Cada pedido invalida al anterior: una respuesta que llega tarde no puede
     pisar el mapeo de otro atributo ni el de unas opciones ya cambiadas. */
  const turnoDeMapeo = new WeakMap();
  async function refrescarMapeo(fila, { editando = false } = {}) {
    const turno = {};
    turnoDeMapeo.set(fila, turno);
    const vigente = () => fila.isConnected && turnoDeMapeo.get(fila) === turno;

    const atributo = categoricoDeLaFila(fila);
    const hayQueMapear = atributo && valoresDeLaFila(fila).length;
    // El bloque de otro atributo se va ahora y no cuando conteste el
    // servidor: mientras tanto diría —y mandaría— categorías ajenas.
    if (!editando || !hayQueMapear) bloqueDeMapeo(fila)?.remove();
    // Sin valores no hay tabla, y el motivo lo dice `avisarDeLaFila`.
    if (!hayQueMapear) return;
    if (editando) {
      await new Promise((ok) => { setTimeout(ok, 350); });
      if (!vigente()) return;
    }
    const rol = atributo.clave;
    let mapeo = {};
    let categorias;
    try {
      const r = await api.atributos.sugerirMapeo(
        rol, valoresDeLaFila(fila).map((v) => v.valor), etiquetasDeLaFila(fila));
      mapeo = r.mapeo || {};
      categorias = r.categorias || [];
    } catch {
      // Sin sugerencia se mapea a mano: es peor no poder mapear que mapear
      // sin ayuda.
      categorias = catalogo.categoriasDe(catalogoDeAtributos, rol);
    }
    if (!vigente()) return;
    pintarMapeo(fila, atributo.etiqueta || rol, mapeo, categorias,
                editando ? elegidosAMano(fila) : {});
  }

  /* R3.9.e — el campo de códigos según el tipo, y los avisos que van con él.

     El campo estaba habilitado para todos los tipos, incluso `abierta`,
     donde no hay códigos posibles: solo invitaba a cargar un mapeo que
     nunca se iba a aplicar. Y una variable marcada como demográfica no va
     al store semántico, así que su texto y su tipo dejan de importar. */
  function ajustarFila(fila) {
    const tipo = fila.querySelector('.p-tipo').value;
    const rol = fila.querySelector('.p-rol').value;
    const opciones$ = fila.querySelector('.p-opciones');
    const texto$ = fila.querySelector('.p-texto');
    const tipo$ = fila.querySelector('.p-tipo');
    const esDemografica = rol !== '';

    // El texto y el tipo solo gobiernan lo que se embebe.
    texto$.disabled = esDemografica;
    tipo$.disabled = esDemografica;
    texto$.classList.toggle('inerte', esDemografica);
    tipo$.classList.toggle('inerte', esDemografica);

    // Una abierta no tiene códigos. Lo cargado se guarda y vuelve si el
    // tipo cambia a uno que sí los admite: perderlo castigaría un clic.
    const admiteCodigos = esDemografica || tipo !== 'abierta';
    if (!admiteCodigos && opciones$.value) {
      fila.dataset.opcionesGuardadas = opciones$.value;
      opciones$.value = '';
    } else if (admiteCodigos && !opciones$.value && fila.dataset.opcionesGuardadas) {
      opciones$.value = fila.dataset.opcionesGuardadas;
      delete fila.dataset.opcionesGuardadas;
    }
    opciones$.disabled = !admiteCodigos;
    opciones$.classList.toggle('inerte', !admiteCodigos);

    opciones$.placeholder = !admiteCodigos ? 'Una abierta no tiene códigos'
      : esDemografica ? '1=Femenino; 2=Masculino'
      // Las numéricas de SPSS suelen traer etiquetas solo para los valores
      // especiales, y esa traducción importa: «→ 99» es ruido, «→ No
      // contesta» es información.
      : tipo === 'numerica' ? 'Solo valores especiales: 98=No sabe; 99=No contesta'
      : '1=Fernet; 2=Whisky';

    marcarFaltantes(fila);
  }

  function marcarFaltantes(fila) {
    [['.p-texto', faltaTexto], ['.p-codigo', faltaCodigo]].forEach(([campo, falta]) => {
      const campo$ = fila.querySelector(campo);
      if (exigirCompletas && falta(fila)) campo$.setAttribute('aria-invalid', 'true');
      else campo$.removeAttribute('aria-invalid');
    });
    avisarDeLaFila(fila);
  }

  function avisarDeLaFila(fila) {
    const tipo = fila.querySelector('.p-tipo').value;
    const rol = rolDe(fila);
    const teniaEtiquetas = fila.dataset.teniaEtiquetas === '1';
    const hayCodigos = Boolean(
      fila.querySelector('.p-opciones').value || fila.dataset.opcionesGuardadas);
    let aviso = '';
    if (exigirCompletas && faltaTexto(fila)) {
      aviso = 'Falta el texto de la pregunta.';
    } else if (exigirCompletas && faltaCodigo(fila)) {
      aviso = 'Falta el código.';
    } else if (rol === '' && identifica(columnaDe(fila))) {
      aviso = 'Identifica a cada fila: no se embebe y no necesita texto.';
    } else if (rol === '' && fila.dataset.columna && PARECE_PERSONAL.test(textoDe(fila))) {
      aviso = 'Parece un dato personal. Si lo es, marcala como demográfica: '
        + 'no puede ir al store semántico.';
    } else if (rol === '') {
      // Da igual si las etiquetas venían del archivo o las escribió alguien
      // recién: en los dos casos se pierden, y en los dos hay que avisar
      // antes de confirmar.
      if (tipo === 'abierta' && (teniaEtiquetas || hayCodigos)) {
        aviso = 'Esta variable tiene etiquetas de respuesta: como abierta se descartan.';
      } else if (tipo === 'cerrada' && !hayCodigos) {
        aviso = 'Sin etiquetas, sus valores se embeben crudos (el código, no la respuesta).';
      }
    } else if (categoricoDeLaFila(fila) && !valoresDeLaFila(fila).length) {
      // Nunca en silencio: sin tabla de mapeo hay que decir por qué. Si la
      // muestra trae valores y la lista está vacía, es que se pasó del tope.
      aviso = `No hay valores para mapear${muestraDe(fila).length
        ? ' (la columna tiene demasiados valores distintos)' : ''}: `
        + 'cargá las opciones, por ejemplo «1=Femenino; 2=Masculino».';
    }
    let nota = fila.querySelector('.p-aviso');
    if (!aviso) { nota?.remove(); return; }
    if (!nota) {
      nota = document.createElement('div');
      nota.className = 'p-aviso';
      fila.appendChild(nota);
    }
    nota.textContent = aviso;
  }

  let proximaClave = 0;
  const agregarFila = (codigo, texto, tipo, opciones, rol, valores, extra) => {
    preguntas$.insertAdjacentHTML(
      'beforeend', filaPregunta(codigo, texto, tipo, opciones, rol, valores, extra));
    const fila = preguntas$.lastElementChild;
    // Una clave propia por fila: el bloque de mapeo va **después** de la
    // fila, no adentro, y sin esto dos variables con el mismo código —o una
    // fila recién agregada, todavía sin código— compartirían bloque.
    fila.dataset.clave = `v${proximaClave += 1}`;
    fila.querySelector('.p-quitar').onclick = (e) => {
      e.preventDefault();
      quitarFila(e.target.closest('.pregunta-fila'));
    };
    fila.querySelector('.p-tipo').onchange = () => {
      ajustarFila(fila);
      pedirPrevia(fila);
    };
    fila.querySelector('.p-rol').onchange = () => {
      ajustarFila(fila);
      // R-MAP.1 — cambiar el atributo reinicia el mapeo: las categorías del
      // nuevo son otras, y conservar lo elegido apuntaría a claves que ya no
      // existen.
      refrescarMapeo(fila);
      pedirPrevia(fila);
      pintarCalidad();
    };
    fila.querySelector('.p-opciones').oninput = () => {
      ajustarFila(fila);
      refrescarMapeo(fila, { editando: true });
      pedirPrevia(fila);
    };
    // R8.8 — la vista previa se actualiza en el momento en que se corrige.
    fila.querySelector('.p-texto').oninput = () => {
      marcarFaltantes(fila);
      pedirPrevia(fila);
    };
    fila.querySelector('.p-codigo').oninput = () => marcarFaltantes(fila);
    ajustarFila(fila);
    if (rol) refrescarMapeo(fila);
  };

  function quitarFila(fila) {
    bloqueDeMapeo(fila)?.remove();
    bloquePrevia(fila)?.remove();
    fila.remove();
  }

  /* ── Fase 8 · Calidad del dato y vista previa ──────────────────────

     El diagnóstico vuelve del servidor junto con el análisis del `.sav`
     (o, con un `.csv`, de `/calidad/diagnostico`). Acá se pinta, y cada
     acción elegida se aplica **a la fila**: al texto, al tipo, a las
     etiquetas o a las decisiones de normalización que la fila guarda. Lo
     que se manda al ingestar sale de las filas, así que lo aplicado es lo
     que viaja y nada más. */
  let diagnostico = null;
  const aplicados = new Set();

  /* El diagnóstico nombra a cada variable con el código que tenía cuando se
     pidió: editarlo después no puede dejar a sus acciones sin fila. */
  const codigoDelDiagnostico = (fila) => fila.dataset.codigoInicial || codigoDe(fila);
  const filaDe = (codigo) => filasDeVariables().find(
    (f) => codigoDelDiagnostico(f) === codigo);
  const normDe = (fila) => {
    try { return JSON.parse(fila.dataset.norm || '{}'); } catch { return {}; }
  };
  const muestraDe = (fila) => {
    try { return JSON.parse(fila.dataset.muestra || '[]'); } catch { return []; }
  };
  const opcionesOriginalesDe = (fila) => {
    try { return JSON.parse(fila.dataset.opcionesOriginales || 'null'); } catch { return null; }
  };

  /* La pregunta tal como se va a mandar: lo que se ve en la fila más las
     decisiones de normalización y el original. */
  function preguntaDeFila(fila, orden) {
    const codigo = fila.querySelector('.p-codigo').value.trim();
    return {
      codigo,
      texto: fila.querySelector('.p-texto').value.trim(),
      tipo: fila.querySelector('.p-tipo').value,
      opciones: parsearOpciones(fila.querySelector('.p-opciones').value.trim()),
      orden,
      ...(fila.dataset.textoOriginal ? { texto_original: fila.dataset.textoOriginal } : {}),
      ...(opcionesOriginalesDe(fila) ? { opciones_originales: opcionesOriginalesDe(fila) } : {}),
      ...normDe(fila),
    };
  }

  function bloquePrevia(fila) {
    return preguntas$.querySelector(
      `.p-previa[data-de="${CSS.escape(fila.dataset.clave || '')}"]`);
  }

  function pintarPrevia(fila, previa) {
    let bloque = bloquePrevia(fila);
    // Solo para las preguntas del estudio: lo demás no se embebe.
    if (!esPregunta(fila)) { bloque?.remove(); return; }
    if (!bloque) {
      bloque = document.createElement('div');
      bloque.className = 'p-previa';
      bloque.dataset.de = fila.dataset.clave || '';
      fila.after(bloque);
    }
    const pregunta = preguntaDeFila(fila, 0);
    if (!pregunta.texto) pregunta.texto = pregunta.codigo;
    bloque.innerHTML = calidad.previaHtml(previa, pregunta, fila.dataset.textoOriginal);
    bloque.querySelectorAll('[data-quitar]').forEach((b) => {
      b.onclick = () => {
        const norm = normDe(fila);
        delete norm[b.dataset.quitar];
        // Las tres de la batería van juntas: sin `solo_marcadas`, los
        // valores marcados no significan nada.
        if (b.dataset.quitar === 'solo_marcadas') {
          delete norm.valores_marcados;
          delete norm.bateria;
        }
        fila.dataset.norm = JSON.stringify(norm);
        pedirPrevia(fila, 0);
      };
    });
    const volver = bloque.querySelector('[data-volver]');
    if (volver) {
      volver.onclick = () => {
        fila.querySelector('.p-texto').value = fila.dataset.textoOriginal;
        marcarFaltantes(fila);
        pedirPrevia(fila, 0);
      };
    }
  }

  /* Pide la vista previa al servidor. Con espera: se llama en cada tecla, y
     una vista previa por tecla sería ruido para el servidor y para la vista. */
  function pedirPrevia(fila, espera = 350) {
    clearTimeout(fila._relojPrevia);
    if (!esPregunta(fila)) { bloquePrevia(fila)?.remove(); return; }
    const muestra = muestraDe(fila);
    if (!muestra.length && !diagnostico) return;
    fila._relojPrevia = setTimeout(async () => {
      const pregunta = preguntaDeFila(fila, 0);
      if (!pregunta.codigo) return;
      if (!pregunta.texto) pregunta.texto = pregunta.codigo;
      try {
        const { items } = await api.calidadDato.vistaPrevia(
          [pregunta], { [pregunta.codigo]: muestra });
        pintarPrevia(fila, items[pregunta.codigo]);
      } catch {
        // Sin vista previa se puede seguir: es una ayuda, no un requisito.
        bloquePrevia(fila)?.remove();
      }
    }, espera);
  }

  /* Todas las vistas previas en un solo pedido, al cargar el archivo. */
  async function pedirTodasLasPrevias() {
    const filas = $$('.pregunta-fila', preguntas$)
      .filter((f) => f.querySelector('.p-rol').value === '');
    const preguntas = filas.map((f, i) => {
      const p = preguntaDeFila(f, i + 1);
      return { ...p, texto: p.texto || p.codigo };
    }).filter((p) => p.codigo);
    if (!preguntas.length) return;
    const muestras = Object.fromEntries(filas.map(
      (f) => [f.querySelector('.p-codigo').value.trim(), muestraDe(f)]));
    try {
      const { items } = await api.calidadDato.vistaPrevia(preguntas, muestras);
      filas.forEach((f) => {
        const codigo = f.querySelector('.p-codigo').value.trim();
        if (items[codigo]) pintarPrevia(f, items[codigo]);
      });
    } catch { /* la vista previa es una ayuda */ }
  }

  /* Aplica una acción elegida: `{codigo: {campo: valor}}`. */
  function aplicarPropuesta(propuesta) {
    Object.entries(propuesta || {}).forEach(([codigo, campos]) => {
      const fila = filaDe(codigo);
      if (!fila) return;
      // Una propuesta de calidad del dato es sobre lo que se embebe. Nunca
      // toca una fila demográfica: quitarla se llevaría su marcado —el
      // correo, el documento— y con él la clave de dedup.
      if (fila.querySelector('.p-rol').value) return;
      if (campos.incluir === false) { quitarFila(fila); return; }
      if ('texto' in campos) fila.querySelector('.p-texto').value = campos.texto || '';
      if ('tipo' in campos) fila.querySelector('.p-tipo').value = campos.tipo;
      if ('opciones' in campos) {
        fila.querySelector('.p-opciones').value = textoDeOpciones(campos.opciones);
        delete fila.dataset.opcionesGuardadas;
      }
      const norm = normDe(fila);
      calidad.CLAVES.forEach((clave) => {
        if (clave in campos) norm[clave] = campos[clave];
      });
      fila.dataset.norm = JSON.stringify(norm);
      ajustarFila(fila);
      pedirPrevia(fila, 0);
    });
  }

  /* El panel de calidad no tiene nada que proponerle a lo que no se embebe:
     ni a una demográfica, que va a la bóveda, ni a la columna que identifica,
     que resuelve a la persona. Sin esto, el celular elegido como
     identificador salía como «posibles datos personales», sobre una columna
     que no llega al store semántico (PEDIDO del celular, parte 2). */
  const noSeEmbebe = (codigo) => {
    const fila = filaDe(codigo);
    return fila ? !esPregunta(fila) : identifica(codigo);
  };

  function pintarCalidad() {
    const destino = $('#calidad-panel', caja);
    if (!diagnostico) return;
    $('#bloque-calidad', caja).classList.remove('hidden');
    // Se filtra al pintar, no al recibir: el rol se puede cambiar después,
    // y una variable que deja de ser demográfica recupera sus hallazgos.
    const visible = calidad.soloSemanticas(diagnostico, noSeEmbebe);
    destino.innerHTML = calidad.panelHtml(visible, aplicados);
    calidad.activarPanel(destino, visible, aplicados,
      (_h, accion) => aplicarPropuesta(accion.propuesta), pintarCalidad);
  }

  const listaNoRespuesta = () => ($('#valores-nr', caja).value || '')
    .split(',').map((v) => v.trim()).filter(Boolean);

  function mostrarDiagnostico(nuevo) {
    diagnostico = nuevo;
    $('#valores-nr', caja).value = (nuevo?.valores_no_respuesta || []).join(', ');
    pintarCalidad();
  }

  /* Con otra lista de no respuesta, se vuelve a detectar **sin volver a
     subir el archivo**: con las muestras de cada variable alcanza para eso.
     Del diagnóstico nuevo se toma solo lo de no respuesta; el resto (la PII,
     por ejemplo) sale del archivo entero y la muestra no lo reemplaza. */
  $('#redetectar', caja).onclick = async (e) => {
    e.preventDefault();
    const filas = $$('.pregunta-fila', preguntas$)
      .filter((f) => f.querySelector('.p-rol').value === '');
    const preguntas = filas.map((f, i) => {
      const codigo = codigoDelDiagnostico(f);
      return { ...preguntaDeFila(f, i + 1), codigo, texto: textoDe(f) || codigo };
    }).filter((p) => p.codigo);
    try {
      const cuerpo = datosArchivo.savBase64
        ? { preguntas, muestras: Object.fromEntries(filas.map(
            (f) => [codigoDelDiagnostico(f), muestraDe(f)])) }
        : { preguntas, filas: calidad.renombrarColumnas(datosArchivo.filas, new Map(
            filasDeVariables().filter((f) => f.dataset.columna)
              .map((f) => [f.dataset.columna, codigoDelDiagnostico(f)]))) };
      const nuevo = await api.calidadDato.diagnostico(
        { ...cuerpo, valores_no_respuesta: listaNoRespuesta() });
      const conservados = (diagnostico?.hallazgos || [])
        .filter((h) => h.tipo !== 'no_respuesta');
      const deNoRespuesta = nuevo.hallazgos.filter((h) => h.tipo === 'no_respuesta');
      const orden = { rompe: 0, mejora: 1, info: 2 };
      const hallazgos = [...conservados, ...deNoRespuesta]
        .sort((a, b) => (orden[a.severidad] - orden[b.severidad]) || (b.cuantos - a.cuantos));
      mostrarDiagnostico({
        ...(diagnostico || nuevo), hallazgos,
        valores_no_respuesta: nuevo.valores_no_respuesta,
        resumen: Object.fromEntries(['rompe', 'mejora', 'info'].map(
          (s) => [s, hallazgos.filter((h) => h.severidad === s).length])),
      });
      toast('Valores de no respuesta detectados de nuevo.', 'ok');
    } catch (error) {
      toast(error.message, 'err');
    }
  };
  agregarFila();
  $('#add-pregunta', caja).onclick = (e) => { e.preventDefault(); agregarFila(); };

  /* R3.12 — qué trae la columna de identidad. El default es `alias`, la
     conducta de siempre, para que nadie tenga que cambiar nada. */
  const AYUDA_IDENTIFICADOR = {
    alias: 'El id que la plataforma le puso al respondente, el mismo que se '
      + 'guardó al enrolar. Ojo: muchas plataformas generan ids nuevos en cada '
      + 'estudio, y entonces ninguna fila va a mapear por acá. Si una fila resulta '
      + 'nueva, se le registra ese id.',
    id_persona: 'El identificador del sistema, precargado en el instrumento '
      + 'desde «Exportar muestra». Es el mapeo directo y el único que no '
      + 'depende de lo que haga la plataforma. Una fila vacía es una persona '
      + 'nueva; un id que no existe es un enlace roto y no entra.',
    documento: 'Respaldo, cuando no se pudo precargar. Al terminar queda '
      + 'registrado el alias de esta plataforma, así la próxima carga ya no '
      + 'necesita el documento.',
    email: 'Respaldo, cuando no se pudo precargar. Al terminar queda '
      + 'registrado el alias de esta plataforma, así la próxima carga ya no '
      + 'necesita el correo.',
    celular: 'Para un panel que trabaja por teléfono o WhatsApp. Se compara '
      + 'en formato internacional (da igual «099 123 456» que «+598 99 123 456»). '
      + 'Si el número lo tiene más de una persona, la fila no se asigna a '
      + 'ninguna: un celular puede ser de un hogar. No deja alias registrado.',
  };
  // Cambiar la columna que identifica cambia qué se embebe: el panel de
  // calidad se vuelve a filtrar con la elección vigente.
  let identificaban = [];
  function repasarIdentificadoras() {
    const cambiaron = [...identificaban, ...identificadoras()];
    identificaban = identificadoras();
    pintarCalidad();
    filasDeVariables().filter((f) => cambiaron.includes(columnaDe(f))).forEach((f) => {
      marcarFaltantes(f);
      pedirPrevia(f, 0);
    });
  }
  $('#columna-id', caja).addEventListener('change', () => {
    repasarIdentificadoras();
    proponerTipo();
  });
  $('#columna-respuesta', caja).addEventListener('change', repasarIdentificadoras);
  const tipoId$ = $('#tipo-identificador', caja);
  const refrescarAyudaIdentificador = (propuesto = false) => {
    $('#hint-identificador', caja).innerHTML = (propuesto
      ? '<strong data-tipo-propuesto>Propuesto: los valores de la columna tienen forma de '
        + 'id_persona (la muestra precargada que volvió del campo).</strong> ' : '')
      + esc(AYUDA_IDENTIFICADOR[tipoId$.value]);
  };
  tipoId$.onchange = () => refrescarAyudaIdentificador();
  refrescarAyudaIdentificador();

  /* R-CTL.4 — si los valores de la columna elegida tienen forma de
     id_persona (UUID), se propone «Trae el id_persona del sistema». Con el
     tipo por defecto, el sistema los buscaba como id de la plataforma, no los
     encontraba y avisaba que no podía identificar a personas que existen.
     Proponer no es imponer: el selector queda a la vista para cambiarlo. */
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function proponerTipo() {
    const columna = $('#columna-id', caja).value;
    if (!columna) return;
    const sugerido = datosArchivo.savBase64
      ? sugeridosDelSav[columna]
      : (() => {
        const valores = calidad.muestraDeFilas(datosArchivo.filas, columna).map((m) => m.valor);
        return valores.length && valores.every((v) => UUID.test(v)) ? 'id_persona' : null;
      })();
    if (sugerido && tipoId$.value !== sugerido) {
      tipoId$.value = sugerido;
      refrescarAyudaIdentificador(true);
    }
  }

  $('#cons-misma', caja).onchange = (e) => {
    $('#grupo-cons-semantico', caja).classList.toggle('hidden', e.target.checked);
  };

  /* Carga del archivo. */
  const zona = $('#dz', caja);
  const entrada = $('#archivo', caja);
  zona.onclick = () => entrada.click();
  zona.ondragover = (e) => { e.preventDefault(); zona.classList.add('activa'); };
  zona.ondragleave = () => zona.classList.remove('activa');
  zona.ondrop = (e) => {
    e.preventDefault();
    zona.classList.remove('activa');
    if (e.dataTransfer.files[0]) cargarArchivo(e.dataTransfer.files[0]);
  };
  entrada.onchange = () => {
    const [archivo] = entrada.files;
    // Sin vaciarlo, volver a elegir el mismo archivo no dispara nada.
    entrada.value = '';
    if (archivo) cargarArchivo(archivo);
  };
  /* R-WA.6 (D98) — las respuestas de WhatsApp llegan como un `.sav` armado
     por el servidor con el diccionario del Flow: entran por el mismo camino
     que uno elegido a mano, y el aviso de lo que quedó sin etiqueta se queda
     fijo arriba (el de la carga se reescribe en cada paso). */
  if (destino.archivoInicial) {
    if (destino.avisoInicial) {
      $('#ing-alerta', caja).insertAdjacentHTML('beforebegin',
        `<div id="ing-aviso-inicial">${alerta(destino.avisoInicial, 'warn')}</div>`);
    }
    cargarArchivo(destino.archivoInicial);
  }

  /* El código y el texto que se proponen para cada columna de un `.csv` o
     `.xlsx`. Con encabezados largos el código es nuestro (`P1`…), y hay que
     saber cuáles usa ya la encuesta: sus cargas escriben el mismo
     cuestionario, y un `P1` repetido pisaría las respuestas de otra pregunta. */
  async function proponerPreguntas(columnas) {
    const propuesta = calidad.proponerPreguntas(columnas);
    if (!propuesta.some((p) => p.texto)) return { propuesta, aviso: '' };
    try {
      const { preguntas } = await api.reproceso.preguntasDeCarga(encuesta.id);
      return { propuesta: calidad.proponerPreguntas(columnas, preguntas), aviso: '' };
    } catch (error) {
      // Todavía no tiene ninguna: es su primera carga.
      if (error.status === 404) return { propuesta, aviso: '' };
      // No se pudo saber. El encabezado entero no choca con ningún código.
      return {
        propuesta: propuesta.map((p) => ({ ...p, codigo: p.texto ? p.columna : p.codigo })),
        aviso: `No se pudieron leer las preguntas que la encuesta ya tiene (${error.message}). `
          + 'Para no pisar ninguna, el código de cada una quedó con el encabezado entero. '
          + 'Volvé a elegir el archivo para reintentar.',
      };
    }
  }

  async function cargarArchivo(archivo) {
    exigirCompletas = false;
    try {
      // `await`, no `return` pelado: sin él la promesa se va sin pasar por
      // el catch de acá y el error queda como «uncaught in promise», con la
      // pantalla congelada en el cartel de «analizando».
      if (/\.sav$/i.test(archivo.name)) return await cargarSav(archivo);
      datosArchivo.savBase64 = null;
      datosArchivo = await leerArchivo(archivo);
      $('#resumen-archivo', caja).textContent =
        `${archivo.name} — ${datosArchivo.filas.length} filas, ${datosArchivo.encabezados.length} columnas.`;
      const select = $('#columna-id', caja);
      select.disabled = false;
      const probable = datosArchivo.encabezados.find(
        (h) => /^(id|id_en_origen|respondent|resp_id|codigo_resp)/i.test(h));
      select.innerHTML = datosArchivo.encabezados
        .map((h) => `<option value="${esc(h)}" ${h === probable ? 'selected' : ''}>${esc(h)}</option>`).join('');
      proponerTipo();
      pintarColumnaRespuesta(datosArchivo.encabezados);

      // Una fila por columna, también la que identifica: se propuso por su
      // nombre («Identifique la marca…» empieza igual que `id`), y al elegir
      // otra, sin su fila se perdería sin que nadie se entere. Mientras se
      // arman los códigos se puede elegir otro archivo: gana el último.
      preguntas$.innerHTML = cargando('6vh');
      const elegido = datosArchivo;
      const { propuesta, aviso } = await proponerPreguntas(datosArchivo.encabezados);
      if (datosArchivo !== elegido) return;
      // Lo que decía de otro archivo ya no vale.
      avisarEnIngesta(aviso ? alerta(aviso, 'warn') : '');
      const conTexto = propuesta.filter((p) => p.texto).length;
      if (conTexto) {
        $('#resumen-archivo', caja).textContent +=
          ` ${conTexto} encabezado(s) se propusieron como texto de su pregunta: `
          + 'revisalos antes de confirmar, es lo que se vectoriza.';
      }

      // Fase 8 — con una muestra de sus valores para la vista previa, y
      // todos los distintos para poder mapearlos si se marca como
      // demográfica: el archivo se leyó acá, así que se cuenta acá (contar no
      // es componer texto, que sí es del servidor). Una columna con valores
      // pero por encima del tope se trata como abierta.
      preguntas$.innerHTML = '';
      propuesta.forEach(({ columna, codigo, texto }) => {
        const muestra = calidad.muestraDeFilas(datosArchivo.filas, columna);
        const valores = calidad.valoresDeFilas(datosArchivo.filas, columna);
        agregarFila(codigo, texto, muestra.length && !valores.length ? 'abierta' : undefined,
          null, '', valores, { muestra, columna, textoOriginal: texto });
      });
      if (!preguntas$.children.length) agregarFila();
      identificaban = identificadoras();

      // El diagnóstico de calidad de un .csv lo hace el servidor con las
      // filas, igual que el de un .sav.
      aplicados.clear();
      try {
        mostrarDiagnostico(await api.calidadDato.diagnostico({
          preguntas: propuesta.map(({ codigo, texto }, i) => (
            { codigo, texto: texto || codigo, tipo: 'cerrada', orden: i + 1 })),
          filas: calidad.renombrarColumnas(datosArchivo.filas,
            new Map(propuesta.map((p) => [p.columna, p.codigo]))),
          ...(diagnostico ? { valores_no_respuesta: listaNoRespuesta() } : {}),
        }));
      } catch {
        // Sin diagnóstico se puede importar igual, como antes de la Fase 8.
        mostrarDiagnostico(null);
      }
      pedirTodasLasPrevias();
    } catch (error) {
      // Los errores del backend ya vienen redactados para que se entiendan
      // —archivo demasiado grande, .sav ilegible, sin permiso—: envolverlos
      // en «no se pudo leer el archivo» los empeora.
      $('#ing-alerta', caja).innerHTML = alerta(
        error instanceof api.ErrorApi
          ? error.message
          : `No se pudo leer el archivo: ${error.message}`);
    }
  }

  /* R3.9 — el .sav lo parsea el backend: no hay librería cliente confiable
     para SPSS y los exports de campo pesan. Lo que vuelve es una propuesta
     editable, no un hecho: la metadata de SPSS suele venir truncada o
     críptica, y el texto de la pregunta es justamente lo que se vectoriza. */
  async function cargarSav(archivo) {
    const alerta$ = $('#ing-alerta', caja);
    const avance = panelDeAvance(alerta$, archivo);
    let analisis;
    let base64;
    try {
      avance.medido('Leyendo el archivo', 0);
      base64 = await leerBase64(archivo, (f) => avance.medido('Leyendo el archivo', f));

      avance.medido('Subiendo al servidor', 0);
      analisis = await api.cargas.analizar(encuesta.id, base64, {
        // Fase 8 — si el analista ya editó la lista de no respuesta (volvió a
        // cargar otro archivo en el mismo modal), se usa la suya.
        extra: diagnostico ? { valores_no_respuesta: listaNoRespuesta() } : {},
        alSubir: (f) => (f < 1
          ? avance.medido('Subiendo al servidor', f)
          : avance.abierto('Analizando el archivo en el servidor…',
              'SPSS se lee entero antes de contestar: con archivos grandes '
              + 'puede tardar unos minutos.')),
      });
    } finally {
      avance.cerrar();
    }
    sugeridosDelSav = Object.fromEntries(analisis.variables
      .map((v) => [v.codigo, v.tipo_identificador_sugerido || null]));
    datosArchivo = { encabezados: analisis.variables.map((v) => v.codigo),
                     filas: [], savBase64: base64 };

    const select = $('#columna-id', caja);
    select.disabled = false;
    const probable = analisis.candidatas_a_id[0] || analisis.variables[0]?.codigo;
    select.innerHTML = analisis.variables
      .map((v) => `<option value="${esc(v.codigo)}" ${v.codigo === probable ? 'selected' : ''}>
        ${esc(v.codigo)}${analisis.candidatas_a_id.includes(v.codigo) ? ' (valores únicos)' : ''}
      </option>`).join('');
    proponerTipo();
    pintarColumnaRespuesta(analisis.variables.map((v) => v.codigo));

    preguntas$.innerHTML = '';
    analisis.variables
      .filter((v) => v.codigo !== probable)
      // El rol viene presugerido, no aplicado: la fila queda a la vista con
      // su marca para confirmar o corregir. Una variable puede ser
      // segmentador en un estudio y ser el objeto de análisis en otro.
      .forEach((v) => agregarFila(
        v.codigo, v.texto, v.tipo, v.opciones, v.demografica_sugerida || '',
        v.valores, { textoOriginal: v.texto_del_archivo || '', muestra: v.muestra }));
    if (!preguntas$.children.length) agregarFila();
    identificaban = identificadoras();

    // Fase 8 — el diagnóstico y la vista previa de cada variable.
    aplicados.clear();
    mostrarDiagnostico(analisis.calidad || null);
    pedirTodasLasPrevias();

    $('#resumen-archivo', caja).textContent =
      `${archivo.name} — ${analisis.filas} filas, ${analisis.variables.length} variables. `
      + 'Revisá los textos antes de confirmar: es lo que se vectoriza.';
    alerta$.innerHTML = analisis.avisos.length
      ? alerta(analisis.avisos.map((a) => a.mensaje).join(' '), 'warn')
      : '';

    await prepararAltaSav(analisis.variables);
  }

  /* R-MIX.2 — la columna del ID de respuesta, opcional. Se propone si hay
     una que se llama así. */
  function pintarColumnaRespuesta(codigos) {
    const select = $('#columna-respuesta', caja);
    const probable = codigos.find((c) => /^(response_?id|id_?respuesta|responseid)$/i.test(c));
    select.disabled = false;
    select.innerHTML = '<option value="">— no declarar —</option>'
      + codigos.map((c) => `<option value="${esc(c)}" ${c === probable ? 'selected' : ''}>${
        esc(c)}</option>`).join('');
  }

  /* R3.9 / D93 — la base legal del alta de las personas nuevas. Se prepara
     con el archivo y se muestra solo si la revisión encontró a quién crear:
     ahí no deja confirmar sin declarar de dónde sale la evidencia. */
  async function prepararAltaSav(variables) {

    /* R7.1 — la versión del consentimiento se elige de lo publicado. Antes
       era un campo de texto que tenía que coincidir exacto con una versión
       activa; tipearla mal no fallaba al escribir sino al crear la primera
       persona, con el archivo ya subido. */
    await consentimiento.cargar();
    $('#caja-version-contacto', caja).innerHTML = consentimiento.selector(
      'contacto_participacion',
      { id: 'cons-contacto-version', etiqueta: 'Versión del texto' });
    $('#caja-version-semantico', caja).innerHTML = consentimiento.selector(
      'uso_semantico',
      { id: 'cons-semantico-version', etiqueta: 'Versión del texto' });
    consentimiento.activarVerTexto(caja);

    /* El texto de la pregunta va en la opción, no solo el código.
       Un desplegable de `var7O10`, `var7O11`, `var9` obliga a adivinar cuál
       es la pregunta de consentimiento, y elegir mal no falla al confirmar:
       falla después, con las 1131 filas rechazadas por no evidenciar nada.
       Pasó, y más de una vez. El código va igual, porque es lo que después
       aparece en los avisos del servidor. */
    const etiqueta = (v) => {
      const texto = (v.texto || '').trim();
      if (!texto || texto === v.codigo) return v.codigo;
      return `${v.codigo} — ${texto.length > 70 ? `${texto.slice(0, 70)}…` : texto}`;
    };
    const opciones = () => '<option value="">— ninguna —</option>'
      + variables.map((v) => `<option value="${esc(v.codigo)}">${esc(etiqueta(v))}</option>`).join('');

    $('#cons-contacto-var', caja).innerHTML = opciones();
    $('#cons-semantico-var', caja).innerHTML = opciones();

    // Precarga: las variables que parecen de consentimiento suelen llamarse
    // así, o preguntarlo en su texto. Es una sugerencia y se cambia con el
    // desplegable.
    const parece = /(^|_)(cons|consent|autoriz|acepta)|consentimiento|autoriza/i;
    const probable = variables.find((v) => parece.test(v.codigo))
      || variables.find((v) => parece.test(v.texto || ''));
    if (probable) {
      $('#cons-contacto-var', caja).value = probable.codigo;
      $('#cons-semantico-var', caja).value = probable.codigo;
    }
  }

  /* El marcado demográfico de la lista de variables: `{variable: campo}`.
     Vale para los dos modos, y es de donde sale el mapeo patronímico que el
     alta necesita. */
  function marcadoDemografico() {
    const marcado = {};
    filasDeVariables().forEach((fila) => {
      const codigo = columnaDe(fila);
      const rol = rolDe(fila);
      if (!codigo || !rol) return;
      // R-MAP.1 — el campo y, cuando es un atributo categórico, qué
      // categoría le corresponde a cada valor del archivo. El backend
      // acepta las dos formas; se manda la nueva solo cuando hay mapeo, para
      // que un archivo sin categóricas siga mandando lo de siempre.
      const mapeo = mapeoDeLaFila(fila);
      marcado[codigo] = mapeo ? { campo: rol, mapeo } : rol;
    });
    return marcado;
  }

  /* Las variables que viajan: las preguntas con su código, y las demográficas
     con su columna y sin exigirles texto —la revisión las muestra yendo a la
     bóveda, y sus opciones traducen los códigos del archivo—. La columna que
     identifica no viaja: no es una pregunta, y en la lista se embebería. */
  const preguntasAEnviar = () => filasDeVariables()
    .map((fila, i) => [fila, preguntaDeFila(fila, i + 1)])
    .filter(([fila]) => !enBlanco(fila) && (rolDe(fila) || esPregunta(fila)))
    .map(([fila, p]) => (rolDe(fila) ? { ...p, codigo: columnaDe(fila) } : p));

  /* Con qué nombre viaja cada columna de un `.csv` o `.xlsx`: la de una
     pregunta, con su código; las demás, con el del archivo. Así el mismo
     archivo subido dos veces manda las mismas filas, y el servidor lo
     reconoce como repetido. */
  const nombresDeColumnas = () => new Map(filasDeVariables()
    .filter((f) => f.dataset.columna && esPregunta(f))
    .map((f) => [f.dataset.columna, codigoDe(f)]));

  /* Por qué todavía no se puede ingestar, o `''`. Ninguna fila se descarta
     en silencio: o viaja, o no es una pregunta, o frena con su nombre. */
  function loQueFalta() {
    const filas = filasDeVariables().filter((f) => !enBlanco(f));
    const nombreDe = (fila) => codigoDe(fila) || fila.dataset.codigoInicial
      || textoDe(fila) || `fila ${filasDeVariables().indexOf(fila) + 1}`;
    const sinTexto = filas.filter(faltaTexto).map(nombreDe);
    const sinCodigo = filas.filter(faltaCodigo).map(nombreDe);

    // Dos columnas con el mismo nombre se pisarían. Cuentan también las del
    // archivo que no tienen fila: la que identifica y las que se quitaron.
    const conFila = new Set(filas.map(columnaDe));
    const nombres = [
      ...filas.map((f) => (esPregunta(f) ? codigoDe(f) : columnaDe(f))),
      ...(datosArchivo.savBase64 ? [] : datosArchivo.encabezados.filter((h) => !conFila.has(h))),
    ].filter(Boolean);
    const repetidos = [...new Set(nombres.filter((n, i) => nombres.indexOf(n) !== i))];

    return [
      sinTexto.length && `Falta el texto en: ${nombrarFilas(sinTexto)}. Es lo que se embebe: `
        + 'escribilo, marcá la variable como demográfica o «no guardar», o quitala con la ×.',
      sinCodigo.length && `Falta el código en: ${nombrarFilas(sinCodigo)}.`,
      repetidos.length && `Código repetido: ${nombrarFilas(repetidos)}. Cada variable necesita `
        + 'el suyo, y no puede ser el de otra columna del archivo.',
      !filas.length && 'No quedó ninguna variable para ingestar.',
    ].filter(Boolean).join(' ');
  }

  /* `{valor: categoria}` de lo elegido en el bloque de esta fila, o `null`
     si la fila no tiene bloque. «No mapear» no viaja: un valor ausente del
     objeto **es** un valor sin mapear, y mandarlo en `null` diría lo mismo
     con más ruido. */
  function mapeoDeLaFila(fila) {
    const bloque = bloqueDeMapeo(fila);
    if (!bloque) return null;
    const mapeo = {};
    bloque.querySelectorAll('.m-cat').forEach((sel) => {
      if (sel.value) mapeo[sel.dataset.valor] = sel.value;
    });
    return mapeo;
  }

  /* El aviso. Es un `confirm` y no un modal propio a propósito: la pantalla
     ya tiene un modal abierto —éste— y anidar otro para una pregunta de sí o
     no complica más de lo que aclara. */
  function confirmarPendientes(pendientes) {
    const detalle = pendientes.map((p) => {
      const valores = p.valores.map(
        (v) => `${v.valor}${v.filas ? ` (${v.filas} fila${v.filas === 1 ? '' : 's'})` : ''}`);
      return `· ${p.variable} → ${p.atributo}: ${valores.join(', ')}`;
    }).join('\n');
    return Promise.resolve(window.confirm(
      'Hay valores del archivo sin mapear a ninguna categoría:\n\n'
      + `${detalle}\n\n`
      + 'Esas personas van a quedar **sin** ese atributo. El valor del '
      + 'archivo se guarda igual, así que se puede corregir el mapeo más '
      + 'adelante sin volver a subirlo.\n\n'
      + '¿Ingestar así?'));
  }

  /* R-MAP.3 — qué quedó sin mapear, para avisar **antes** de ingestar. */
  function valoresSinMapear() {
    const pendientes = [];
    $$('.pregunta-fila', preguntas$).forEach((fila) => {
      const bloque = bloqueDeMapeo(fila);
      if (!bloque) return;
      const sinMapear = [...bloque.querySelectorAll('.m-cat')]
        .filter((s) => !s.value)
        .map((s) => ({ valor: s.dataset.valor,
                       filas: Number(s.dataset.filas) || null }));
      if (sinMapear.length) {
        pendientes.push({
          variable: fila.querySelector('.p-codigo').value.trim(),
          atributo: fila.querySelector('.p-rol').value,
          valores: sinMapear,
        });
      }
    });
    return pendientes;
  }

  /* Arma el cuerpo del modo «crear individuos». Valida acá lo que el
     backend también valida: no para reemplazarlo —la autoridad es el
     backend— sino para no hacerle subir el archivo entero a alguien que se
     olvidó de completar un campo. */
  function cuerpoDeAltaSav() {
    const marcado = marcadoDemografico();
    const campos = new Set(Object.values(marcado));
    if (!['documento', 'email', 'nombre'].some((c) => campos.has(c))) {
      throw new Error('Para crear personas hace falta marcar al menos una '
        + 'variable como documento, correo o nombre: sin eso no hay con qué '
        + 'identificarlas.');
    }

    // Los selectores listan las columnas del archivo; la evidencia se busca en
    // las filas que viajan.
    const nombres = nombresDeColumnas();
    const elegida = (id) => {
      const columna = $(id, caja).value;
      return nombres.get(columna) ?? columna;
    };
    const contacto = {
      variable: elegida('#cons-contacto-var'),
      valor_afirmativo: $('#cons-contacto-valor', caja).value.trim(),
      version_texto: ($('#cons-contacto-version', caja)?.value || '').trim(),
    };
    const misma = $('#cons-misma', caja).checked;
    const semantico = misma ? { ...contacto } : {
      variable: elegida('#cons-semantico-var'),
      valor_afirmativo: $('#cons-semantico-valor', caja).value.trim(),
      version_texto: ($('#cons-semantico-version', caja)?.value || '').trim(),
    };

    for (const [etiqueta, regla] of [['contacto', contacto], ['uso semántico', semantico]]) {
      if (!regla.version_texto) {
        throw new Error(
          `No hay texto de consentimiento publicado y activo para `
          + `${etiqueta}. Se publica en Inscripciones → Textos de `
          + `consentimiento; sin él, la base rechaza el alta.`);
      }
      if (!regla.variable || !regla.valor_afirmativo) {
        throw new Error(`Falta declarar la evidencia de consentimiento de `
          + `${etiqueta}: qué variable la contiene y qué valor cuenta como `
          + `afirmativo.`);
      }
    }

    return {
      // El panel (si lo hay) lo decide el servidor por la encuesta.
      evidencia_consentimiento: {
        contacto_participacion: contacto,
        uso_semantico: semantico,
      },
    };
  }

  /* El aviso del modal vive arriba de todo y el botón de Ingestar, abajo
     del todo: con una lista larga de variables, al apretar el botón el
     usuario está mirando el pie y no ve nada de lo que pasa. Ni la barra de
     avance ni, peor, el error que le dice qué le falta completar. Así que
     todo lo que escribe ahí sube la vista primero. */
  function avisarEnIngesta(html) {
    const alerta$ = $('#ing-alerta', caja);
    alerta$.innerHTML = html;
    alertaPie$.innerHTML = html;
    // De golpe y no con `smooth`: el desplazamiento suave tarda unos 300 ms
    // y una respuesta rápida termina antes, así que el usuario alcanza a ver
    // la vista moviéndose hacia algo que ya no está. Acá lo que importa es
    // que el cartel esté a la vista en el momento, no que el viaje sea lindo.
    caja.scrollTop = 0;
    return alerta$;
  }

  /* R-ING.2 — si el servidor dice que ya hay una ingesta en curso para
     este destino, no es un error para corregir: se dice y se ofrece ir a
     su avance. Cualquier otro error, con su motivo junto al botón. */
  function mostrarErrorDeIngesta(error) {
    if (error.codigo !== 'ingesta_en_curso' || !error.detalle?.trabajo_id) {
      avisarEnIngesta(alerta(error.message));
      return;
    }
    avisarEnIngesta(`<div class="alert alert-info">${esc(error.message)}
      <div style="margin-top:.5rem"><button class="btn btn-orange btn-sm"
        data-ver-en-curso>Ver su avance</button></div></div>`);
    $$('[data-ver-en-curso]', caja).forEach((boton) => {
      boton.onclick = () => {
        cerrarModal();
        reanudarIngesta(error.detalle.trabajo_id, { esCarga, alTerminar });
      };
    });
  }

  /* R7.2 · El paso de revisión ─────────────────────────────────────

     Devuelve `true` si se confirmó, `false` si se volvió a corregir. Volver
     atrás no pierde nada: el modal de definición sigue abierto debajo, con
     todo lo que se había puesto. */
  async function revisarAntesDeImportar(cuerpo) {
    let resumen;
    // R-TEM.2 — en una carga, la revisión trae además la propuesta de
    // temáticas. Solo se pide a Claude si cambiaron las preguntas (código o
    // texto) desde la última. Si solo cambió qué variables son demográficas,
    // el servidor ajusta la lista ya editada sin llamar a nadie (R-TEM.13):
    // retira las temáticas que salían solo de las variables marcadas.
    // La firma sale de las filas y no del cuerpo, donde una demográfica viaja
    // con otro nombre. Sin la que identifica: elegir otra cambia las preguntas.
    const firma = JSON.stringify(filasDeVariables()
      .filter((f) => !identifica(columnaDe(f)))
      .map((f) => [codigoDe(f), textoDe(f)]).filter(([codigo, texto]) => codigo && texto));
    const proponer = esCarga && (tematicasElegidas === null || firma !== firmaDeLaPropuesta);
    // R-ING.1 — en el momento del clic, antes de que conteste el servidor:
    // preparar la revisión lee el archivo entero y, en una carga, le pide
    // las temáticas a Claude. Sin esto el modal quedaba quieto y no había
    // forma de distinguir «está procesando» de «no hizo nada».
    const bloqueo = bloquearModal(caja);
    const indicador = indicarProcesando([$('#ing-alerta', caja), alertaPie$]);
    caja.scrollTop = 0;
    try {
      resumen = await enviarIngesta({
        ...cuerpo, solo_revisar: true,
        ...(esCarga ? { proponer_tematicas: proponer } : {}),
        ...(esCarga && !proponer ? { tematicas_editadas: tematicasElegidas || [] } : {}),
      });
    } catch (error) {
      indicador.quitar();
      bloqueo.soltar();
      mostrarErrorDeIngesta(error);
      return false;
    }
    indicador.quitar();
    bloqueo.soltar();
    /* Dentro del mismo modal y no en uno nuevo: `modal()` cierra el
       anterior, así que un modal encima destruiría el formulario y «volver
       a corregir» no tendría a qué volver. Acá el formulario sigue intacto
       debajo, solo oculto. */
    const revision$ = $('#ing-revision', caja);
    const formulario$ = $('#ing-formulario', caja);
    // Sin clave de dedup la revisión no frena: ofrece las dos salidas con su
    // nombre. «Confirmar e importar» a secas, debajo de un cartel rojo, se
    // lee como «no se puede», y es justo lo que el analista puede decidir.
    const sinClave = Boolean(resumen.sin_clave_de_dedup);
    // D93 · R-MIX.4 — hay personas nuevas para crear y todavía no se declaró
    // su base legal: se pide en el formulario (paso 4) y no se confirma.
    const faltaAlta = Boolean(resumen.reconocimiento?.requiere_consentimiento)
      && !cuerpo.evidencia_consentimiento;
    if (resumen.reconocimiento?.requiere_consentimiento && !requiereAlta) {
      requiereAlta = true;
      // Con un .sav los selectores del paso 4 se armaron al analizarlo; con
      // un .csv o un .xlsx, recién ahora, cuando hacen falta.
      if (!datosArchivo.savBase64) {
        prepararAltaSav(datosArchivo.encabezados.map((h) => ({ codigo: h, texto: h })));
      }
      $('#bloque-alta', caja).classList.remove('hidden');
      $('#bloque-canales', caja)?.classList.remove('hidden');
    }
    if (faltaAlta) {
      /* R-ALT.1 (D95) — los pasos 4 y 5 viven en el formulario. Mostrarlos
         con la revisión a la vista era activarlos en algo oculto: el usuario
         tenía que adivinar que debía volver atrás. Se vuelve solo, con el
         motivo arriba y el paso 4 a la vista; «Siguiente» revisa de nuevo. */
      const r = resumen.reconocimiento;
      const destacadas = (r.advertencias || []).filter((a) => a.destacada);
      avisarEnIngesta(`<div class="alert alert-warn" data-falta-alta>
          <p><strong>La revisión encontró ${r.a_crear + r.en_revision} persona(s)
          nuevas. Completá su base legal para poder confirmar.</strong></p>
          <p class="small">${esc(r.texto)}. ${esc(r.detalle_nuevas || '')}</p>
          <button class="btn btn-orange btn-sm" data-siguiente-alta>Siguiente</button></div>`
        + destacadas.map((a) => alerta(a.mensaje, 'error')).join(''));
      $$('[data-siguiente-alta]', caja).forEach((boton) => {
        // El mismo camino que «Ingestar»: vuelve a pedir la revisión.
        boton.onclick = () => $('.modal-foot [data-accion="1"]', caja)?.click();
      });
      $('#bloque-alta', caja).scrollIntoView({ block: 'start' });
      return false;
    }
    revision$.innerHTML = identidadDeLaRevision(resumen, cuerpo)
      + reconocimientoHtml(resumen.reconocimiento, faltaAlta)
      + avisosDeLaCarga(resumen) + resumenHtml(resumen) + (esCarga ? `
      <h4>Temáticas del estudio</h4>
      <p class="small">De qué trata este estudio, y qué preguntas sustentan cada
        temática: un panelista la tiene si respondió al menos una. ${proponer
        ? (resumen.tematicas?.solo_preguntas_nuevas
          ? 'El estudio ya tenía temáticas: Claude propuso solo para las preguntas '
            + 'nuevas de este archivo. Aceptá, quitá o agregá.'
          : 'Claude las propuso a partir de los textos de las preguntas que van al store '
            + 'semántico (ni respuestas ni demográficos): aceptá, quitá o agregá.')
        : 'Las que dejaste en la revisión anterior.'} Se guardan al confirmar, y se
        pueden editar después desde la encuesta o la sección Cargas.</p>
      ${resumen.tematicas?.retiradas?.length ? alerta(
        `Se retiraron ${resumen.tematicas.retiradas.length} temática(s) que salían solo de `
        + 'variables marcadas como demográficas o de identidad: '
        + `${resumen.tematicas.retiradas.join(', ')}. Vuelven si desmarcás esas variables.`,
        'info') : ''}
      <div id="rev-tematicas">${cargando('6vh')}</div>` : '') + `
      <div class="modal-foot pie-revision" style="padding-left:0;padding-right:0">
        <button class="btn btn-outline" id="volver-a-corregir">${sinClave
          ? 'Volver a corregir el mapeo' : 'Volver a corregir'}</button>
        <button class="btn btn-orange" id="confirmar-importar" ${faltaAlta ? 'disabled' : ''}>${sinClave
          ? 'Continuar igual, sin clave de dedup' : 'Confirmar e importar'}</button>
      </div>
      <p class="small muted aviso-cerrar" id="aviso-cerrar-revision">${esc(AVISO_CERRAR)}</p>`;
    revision$.classList.remove('hidden');
    formulario$.classList.add('hidden');
    // Se engancha en el momento, antes de esperar nada más: un cambio de
    // tipo hecho mientras cargan las temáticas tampoco puede perderse.
    // R-CTL.4 — cambiar el tipo deja el resumen desactualizado: no se
    // confirma con un resumen calculado con otro tipo. «Revisar de nuevo»
    // vuelve a pedirlo con el tipo nuevo.
    const tipoEnRevision$ = $('#tipo-en-revision', revision$);
    tipoEnRevision$.onchange = () => {
      tipoId$.value = tipoEnRevision$.value;
      refrescarAyudaIdentificador();
      const vigente = tipoEnRevision$.value === cuerpo.tipo_identificador;
      $('#resumen-desactualizado', revision$).hidden = vigente;
      $('#confirmar-importar', revision$).disabled = !vigente;
    };
    // El pie del modal se esconde mientras se revisa. Si quedaba a la vista,
    // apretar su «Ingestar» volvía a pedir la revisión, la pintaba igual
    // encima y dejaba la anterior colgada: para quien mira, el botón no
    // hacía nada. Ése fue el «cuelgue» del bug.
    pie$.classList.add('hidden');
    alertaPie$.innerHTML = '';
    caja.scrollTop = 0;

    let editorTematicas = null;
    let retiradasAhora = [];
    if (esCarga) {
      const [{ items: vocabulario }, { areas }] = await Promise.all([
        api.tematicas.listar().catch(() => ({ items: [] })),
        api.tematicas.taxonomia().catch(() => ({ areas: [] })),
      ]);
      const propuesta = resumen.tematicas;
      const retiradas = new Set(propuesta?.retiradas || []);
      retiradasAhora = (tematicasElegidas || []).filter((t) => retiradas.has(t.nombre));
      editorTematicas = editorDeTematicas($('#rev-tematicas', revision$), {
        vocabulario,
        areas,
        // R-TEM.6 — las preguntas que se pueden asociar son las que van al
        // store semántico: las mismas que vio Claude.
        preguntasDisponibles: resumen.al_store_semantico?.variables || [],
        puedeDesmarcar: false,
        // R-EU.2 — las del estudio son el punto de partida: lo que se
        // guarda reemplaza la lista entera.
        iniciales: proponer ? (propuesta?.actuales || [])
          : (propuesta?.editadas || tematicasElegidas || [])
            .map((t) => ({ ...t, nueva: t.nueva })),
        propuesta: proponer ? (propuesta?.propuesta || []) : [],
        aviso: proponer ? propuesta?.aviso : null,
      });
      if (proponer) firmaDeLaPropuesta = firma;
    }

    return new Promise((resolver) => {
      const cerrar = (confirmado) => {
        if (editorTematicas) {
          tematicasAGuardar = editorTematicas.valor();
          const vigentes = new Set(tematicasAGuardar.map((t) => t.nombre));
          tematicasElegidas = [...tematicasAGuardar,
            ...retiradasAhora.filter((t) => !vigentes.has(t.nombre))];
        }
        revision$.classList.add('hidden');
        revision$.innerHTML = '';
        formulario$.classList.remove('hidden');
        pie$.classList.remove('hidden');
        resolver(confirmado);
      };
      $('#volver-a-corregir', revision$).onclick = () => cerrar(false);
      $('#revisar-de-nuevo', revision$).onclick = () => {
        cerrar(false);
        setTimeout(() => correr(), 0);
      };
      $('#confirmar-importar', revision$).onclick = () => {
        if (faltaAlta) return;
        if (tipoId$.value !== cuerpo.tipo_identificador
            || $('#columna-id', caja).value !== cuerpo.columna_id) {
          $('#resumen-desactualizado', revision$).hidden = false;
          toast('El resumen se calculó con otro identificador: revisalo de nuevo.', 'err');
          return;
        }
        // R-EU.3 — el mismo archivo otra vez: se confirma a propósito, en el
        // mismo modal (uno nuevo cerraría este y se perdería el mapeo).
        if (resumen.archivo_repetido && !$('#confirmar-repetido', revision$)?.checked) {
          $('#aviso-repetido', revision$)?.scrollIntoView({ block: 'center' });
          toast('Marcá que querés procesar otra vez el mismo archivo, o volvé atrás.', 'err');
          return;
        }
        confirmarRepetido = Boolean(resumen.archivo_repetido);
        excluirNoConvocados = Boolean($('#excluir-no-convocados', revision$)?.checked);
        cerrar(true);
      };
      // El resumen es el registro de qué se definió en esta carga: se copia
      // y se pega en el correo donde alguien pregunta «¿qué cargaste?».
      $('#copiar-resumen', revision$).onclick = () => {
        navigator.clipboard?.writeText(resumenTexto(resumen));
        toast('Resumen copiado.', 'ok');
      };
    });
  }

  const filaVar = (v, extra = '') => `
    <tr><td><code>${esc(v.codigo)}</code></td>
        <td>${esc(v.texto || '—')}</td>
        <td>${extra}</td></tr>`;

  /* R-CTL.4 — con qué tipo se va a identificar a cada fila, a la vista y
     editable en la misma revisión. Si los valores tienen forma de id_persona
     y se eligió otro tipo, lo dice. */
  function identidadDeLaRevision(r, cuerpo) {
    const i = r.identidad || {};
    // El tipo con que se pidió este resumen (el de la pantalla al revisar).
    const tipo = cuerpo.tipo_identificador || i.tipo_identificador;
    return `<div class="aviso" id="identidad-revision">
      <h4>Cómo se identifica a cada fila</h4>
      <div class="form-row"><div class="form-group" style="margin:0">
        <label>Columna «${esc(i.columna_id || '')}», identificada como</label>
        <select class="fselect" id="tipo-en-revision">${[...tipoId$.options].map((o) =>
          `<option value="${esc(o.value)}" ${o.value === tipo ? 'selected' : ''}>${
            esc(o.textContent)}</option>`).join('')}</select></div></div>
      ${i.aviso_tipo ? alerta(i.aviso_tipo, 'warn') : ''}
      <div class="alert alert-warn" id="resumen-desactualizado" hidden>
        <strong>El resumen está desactualizado:</strong> se calculó con otro tipo de
        identificador. No se puede confirmar hasta revisarlo de nuevo.
        <div style="margin-top:.4rem"><button class="btn btn-orange btn-sm"
          id="revisar-de-nuevo">Revisar de nuevo</button></div></div>
    </div>`;
  }

  /* D93 · R-MIX.3 — cuántas filas son de personas que ya existen, cuántas
     nuevas (y de ellas, cuántas reconoció el dedup y cuántas se crean) y
     cuántas traen un id_persona desconocido. Una proporción de nuevas
     inesperada va destacada: es la protección que daba el modo «ya existen»
     contra una columna o un tipo mal elegidos. */
  function reconocimientoHtml(r, faltaAlta) {
    if (!r) return '';
    const destacadas = (r.advertencias || []).filter((a) => a.destacada);
    const resto = (r.advertencias || []).filter((a) => !a.destacada);
    return `${destacadas.map((a) => `<div class="aviso grave" id="aviso-proporcion">
        <h4>¿La columna identificadora es la correcta?</h4><p>${esc(a.mensaje)}</p></div>`).join('')}
      <div class="aviso" id="reconocimiento">
        <h4>Existentes y nuevas</h4>
        <p><strong id="reconocimiento-texto">${esc(r.texto)}</strong></p>
        ${r.nuevas ? `<p class="small">${esc(r.detalle_nuevas)}</p>` : ''}
        ${resto.map((a) => alerta(a.mensaje, a.grave ? 'error' : 'warn')).join('')}
        ${faltaAlta ? `<div class="alert alert-error" id="falta-alta">Hay
          <strong>${r.a_crear + r.en_revision}</strong> persona(s) nuevas para crear:
          volvé a corregir y declará en el paso 4 qué variable evidencia su
          consentimiento. Sin eso no hay base legal para el alta.</div>` : ''}
      </div>`;
  }

  /* D81 — lo que la revisión de una carga dice antes que todo lo demás:
     el archivo repetido (R-EU.3), los no convocados (R-EU.4) y quiénes
     quedan sin cada consentimiento y qué implica (R-EU.6). */
  function avisosDeLaCarga(r) {
    const partes = [];
    if (r.archivo_repetido) {
      partes.push(`<div class="alert alert-warn" id="aviso-repetido">
        <strong>Este archivo ya se cargó</strong> en esta encuesta: es idéntico al de la
        carga «${esc(r.archivo_repetido.nombre)}» (${esc(fechaHora(r.archivo_repetido.creado_en))}).
        Procesarlo otra vez no duplica personas ni respuestas, pero vuelve a escribirlo todo.
        <div style="margin-top:.4rem"><label class="check"><input type="checkbox"
          id="confirmar-repetido" /> Sí, procesarlo otra vez</label></div></div>`);
    }
    const nc = r.no_convocados;
    if (nc && nc.cuantos) {
      partes.push(`<div class="aviso" id="aviso-no-convocados">
        <h4>${nc.cuantos} persona(s) no estaban convocadas</h4>
        <p>${esc(nc.mensaje)}</p>
        <p class="small muted">${nc.existentes} ya existen en el sistema y
          ${nc.sin_identificar} no se pudieron identificar${nc.tipo_etiqueta
            ? ` como ${esc(nc.tipo_etiqueta)}` : ''}. Ids en el archivo:
          ${esc(nc.ids_en_origen.slice(0, 12).join(', '))}${nc.ids_en_origen.length > 12 || nc.mas ? '…' : ''}</p>
        <label class="check"><input type="checkbox" id="excluir-no-convocados" />
          Excluirlas de esta carga</label>
      </div>`);
    }
    // R-CAN.1 — con canales declarados, cuántas personas quedan con cada uno
    // y cuántas no, por motivo.
    if (r.canales) {
      partes.push(`<div class="aviso" id="aviso-canales">
        <h4>Canales aceptados</h4>
        ${canales.previaHtml(r.canales)}
        <p class="small muted">Quien revocó el canal no se reactiva: se reactiva de a una
          persona, desde su ficha.</p></div>`);
    }
    const sin = (r.consentimiento_por_finalidad || []).filter((c) => c.sin_consentimiento);
    if (sin.length) {
      partes.push(`<div class="aviso">
        <h4>Quiénes quedan sin consentimiento</h4>
        <ul class="puntos">${sin.map((c) => `<li><strong>${c.sin_consentimiento}</strong>
          sin <code>${esc(c.finalidad)}</code> → ${esc(c.implica)}</li>`).join('')}</ul>
        <p class="small muted">Se registra tal como vino. Quien no consiente no va a la
          lista negra: la lista negra es para fraude, calidad o comportamiento.</p>
      </div>`);
    }
    return partes.join('');
  }

  function resumenHtml(r) {
    // Ninguna advertencia del resumen frena (`bloquea: false`): lo que frena
    // lo rechaza el servidor y se ve junto al botón. `grave` es cómo se
    // muestra, no si se puede seguir.
    const sinClave = r.advertencias.find((a) => a.tipo === 'sin_clave_de_dedup');
    const graves = r.advertencias.filter((a) => a.grave && a !== sinClave);
    const leves = r.advertencias.filter((a) => !a.grave);
    return `
    ${sinClave ? `<div class="aviso grave" id="aviso-sin-clave">
      <h4>Esta carga no tiene clave de deduplicación</h4>
      <p>${esc(sinClave.mensaje)}</p>
      <p class="small">Abajo: <strong>Volver a corregir el mapeo</strong> o
        <strong>Continuar igual</strong>.</p></div>` : ''}
    ${graves.map((a) => alerta(a.mensaje, 'error')).join('')}
    ${leves.map((a) => alerta(a.mensaje, 'warn')).join('')}

    <div class="grid-datos">
      <div class="tarjeta-dato"><div class="valor">${r.volumen.filas_del_archivo}</div>
        <div class="etiqueta">filas en el archivo</div></div>
      <div class="tarjeta-dato"><div class="valor">${r.volumen.personas_estimadas}</div>
        <div class="etiqueta">personas que quedarían</div></div>
      <div class="tarjeta-dato"><div class="valor">${r.volumen.respuestas_a_escribir}</div>
        <div class="etiqueta">respuestas a escribir</div></div>
      ${r.volumen.descartadas_no_marcadas ? `<div class="tarjeta-dato">
        <div class="valor">${r.volumen.descartadas_no_marcadas}</div>
        <div class="etiqueta">no marcadas, descartadas</div></div>` : ''}
      ${r.volumen.descartadas_no_respuesta ? `<div class="tarjeta-dato">
        <div class="valor">${r.volumen.descartadas_no_respuesta}</div>
        <div class="etiqueta">de no respuesta, descartadas</div></div>` : ''}
    </div>

    <h4>Identidad</h4>
    <table class="tabla"><tbody>
      <tr><td>Modo</td><td>${r.identidad.crea_personas
        ? '<strong>Crear los individuos en esta carga</strong>'
        : 'Los panelistas ya existen'}</td></tr>
      <tr><td>Columna que identifica</td>
          <td><code>${esc(r.identidad.columna_id || '—')}</code>
              ${r.identidad.columna_id_texto
                ? `— ${esc(r.identidad.columna_id_texto)}` : ''}</td></tr>
      <tr><td>Tipo de identificador</td>
          <td>${esc(r.identidad.tipo_identificador)}</td></tr>
      <tr><td>Panel</td><td>${r.panel.sin_panel
        ? 'No quedan asociados a ningún panel'
        : `Quedan en el panel #${esc(r.panel.panel_id)}${r.panel.nombre
            ? ` (el de «${esc(r.panel.nombre)}»)` : ''}`}</td></tr>
    </tbody></table>

    <h4>Consentimiento</h4>
    ${r.consentimiento.aplica ? `
      <table class="tabla">
        <thead><tr><th>Finalidad</th><th>Variable</th><th>Vale como sí</th><th>Versión</th></tr></thead>
        <tbody>${r.consentimiento.finalidades.map((f) => `
          <tr><td>${esc(f.finalidad)}</td>
              <td><code>${esc(f.variable)}</code>
                  ${f.variable_texto ? `<div class="small">${esc(f.variable_texto)}</div>` : ''}</td>
              <td>${f.valores_afirmativos.map((v) => `<code>${esc(v)}</code>`).join(' ')}</td>
              <td>${esc(f.version_texto)}</td></tr>`).join('')}
        </tbody>
      </table>` : `<p class="small">${esc(r.consentimiento.nota)}</p>`}

    ${dedupHtml(r.dedup, r.volumen)}

    <h4>Al store semántico · ${r.al_store_semantico.cuantas} variable(s)</h4>
    <table class="tabla">
      <thead><tr><th>Código</th><th>Texto de la pregunta</th><th>Tipo</th>
                 <th class="num">Genera</th></tr></thead>
      <tbody>${r.al_store_semantico.variables.map((v) => `
        <tr><td><code>${esc(v.codigo)}</code></td>
            <td>${esc(v.texto || '—')}
              ${Object.keys(v.normalizacion || {}).length
                ? `<div class="chips">${calidad.chipsHtml(v.normalizacion)
                    .replace(/<button[^>]*>×<\/button>/g, '')}</div>` : ''}</td>
            <td>${esc(v.tipo || '')}</td>
            <td class="num">${v.respuestas_que_genera ?? '—'}</td></tr>`).join('')
        || '<tr><td colspan="4">Ninguna</td></tr>'}
      </tbody>
    </table>

    ${previasHtml(r)}

    <h4>A la bóveda · identidad y contacto</h4>
    <table class="tabla">
      <thead><tr><th>Código</th><th>Texto de la pregunta</th><th>Campo</th></tr></thead>
      <tbody>${r.a_la_boveda.identidad_y_contacto.map(
        (v) => filaVar(v, `<strong>${esc(v.campo)}</strong>`)).join('')
        || '<tr><td colspan="3">Ninguna</td></tr>'}
      </tbody>
    </table>

    <h4>A la bóveda · atributos demográficos</h4>
    <table class="tabla">
      <thead><tr><th>Código</th><th>Texto de la pregunta</th><th>Atributo y mapeo</th></tr></thead>
      <tbody>${r.a_la_boveda.demograficas.map((v) => filaVar(v,
        `<strong>${esc(v.campo)}</strong>`
        + (Object.keys(v.mapeo || {}).length
            ? `<div class="small">${Object.entries(v.mapeo).map(
                ([k, val]) => `${esc(k)} → ${esc(val)}`).join(' · ')}</div>`
            : ''))).join('') || '<tr><td colspan="3">Ninguna</td></tr>'}
      </tbody>
    </table>

    <h4>Excluidas · ${r.excluidas.length}</h4>
    <table class="tabla">
      <thead><tr><th>Código</th><th>Motivo</th></tr></thead>
      <tbody>${r.excluidas.map((v) => `
        <tr><td><code>${esc(v.codigo)}</code></td>
            <td>${esc(v.motivo)}</td></tr>`).join('')
        || '<tr><td colspan="2">Ninguna</td></tr>'}
      </tbody>
    </table>

    <button class="btn btn-outline btn-sm" id="copiar-resumen"
            style="margin-top:0.8rem">Copiar el resumen</button>`;
  }

  /* R8.8 — en la revisión, el texto embebido real de cada variable. Es lo
     que más errores evita de toda la fase: ver «… → Checked» escrito tal
     cual, antes de ingestar, hace evidente lo que ninguna lista deja ver. */
  function previasHtml(r) {
    const previas = Object.entries(r.vista_previa || {});
    if (!previas.length) return '';
    return `
    <h4>Cómo va a quedar el texto embebido</h4>
    <table class="tabla">
      <thead><tr><th>Código</th><th>Ejemplos reales del archivo</th></tr></thead>
      <tbody>${previas.map(([codigo, p]) => `
        <tr><td><code>${esc(codigo)}</code>
              <div class="small muted">${p.genera} de ${p.respuestas}</div></td>
            <td>${(p.ejemplos || []).map((e) => (e.texto_embebido
              ? `<div class="small mono">${esc(e.texto_embebido)}</div>`
              : `<div class="small muted"><s>${esc(e.valor)}</s> · ${esc(
                  calidad.MOTIVOS[e.motivo] || e.motivo)}</div>`)).join('')
              || '<span class="small muted">Sin valores.</span>'}</td></tr>`).join('')}
      </tbody>
    </table>`;
  }

  /* El conteo que detecta el error que destruye datos. Va en su propia
     sección y no mezclado entre los números de volumen. */
  function dedupHtml(dedup, volumen) {
    if (!dedup.length) return '';
    return `
    <h4>Claves de deduplicación</h4>
    <table class="tabla">
      <thead><tr><th>Clave</th><th class="num">Filas con valor</th>
                 <th class="num">Valores distintos</th>
                 <th class="num">Filas que colisionan</th>
                 <th>Ejemplos repetidos</th></tr></thead>
      <tbody>${dedup.map((c) => `
        <tr class="${c.sospechosa ? 'fila-problema' : ''}">
          <td>${esc(c.clave)}
              <div class="small">${c.variables.map(
                (v) => `<code>${esc(v)}</code>`).join(' + ')}</div></td>
          <td class="num">${c.filas_con_valor}
              <div class="small muted">${esc(c.cobertura || '')}</div></td>
          <td class="num"><strong>${c.valores_distintos}</strong></td>
          <td class="num">${c.filas_que_colisionan}</td>
          <td class="small">${c.ejemplos.map(
            (e) => `${esc(e.valor)} (${e.filas})`).join(', ') || '—'}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <p class="small">${volumen.filas_del_archivo} filas del archivo quedarían
      en <strong>${volumen.personas_estimadas}</strong> persona(s).
      ${volumen.filas_sin_clave_de_dedup
        ? `${volumen.filas_sin_clave_de_dedup} no traen ninguna clave y no se
           pueden agrupar con nadie.` : ''}</p>`;
  }

  /* La versión copiable, para pegar donde alguien pregunte qué se cargó. */
  function resumenTexto(r) {
    const lineas = [
      `Modo: ${r.identidad.modo}`,
      `Columna identificadora: ${r.identidad.columna_id} (${r.identidad.tipo_identificador})`,
      `Panel: ${r.panel.sin_panel ? 'sin panel' : r.panel.nombre}`,
      `Filas: ${r.volumen.filas_del_archivo} · Personas estimadas: ${r.volumen.personas_estimadas}`
        + ` · Respuestas: ${r.volumen.respuestas_a_escribir}`
        + (r.volumen.descartadas_no_marcadas
          ? ` · Descartadas no marcadas: ${r.volumen.descartadas_no_marcadas}` : '')
        + (r.volumen.descartadas_no_respuesta
          ? ` · Descartadas no respuesta: ${r.volumen.descartadas_no_respuesta}` : ''),
      '',
      `Al store semántico (${r.al_store_semantico.cuantas}): `
        + r.al_store_semantico.variables.map((v) => v.codigo).join(', '),
      `A la bóveda: ` + [...r.a_la_boveda.identidad_y_contacto,
                         ...r.a_la_boveda.demograficas]
        .map((v) => `${v.codigo} → ${v.campo}`).join(', '),
      `Excluidas: ` + r.excluidas.map((v) => v.codigo).join(', '),
    ];
    if (r.consentimiento.aplica) {
      lineas.push('', ...r.consentimiento.finalidades.map(
        (f) => `${f.finalidad}: ${f.variable} = ${f.valores_afirmativos.join('/')}`
               + ` · ${f.version_texto}`));
    }
    r.dedup.forEach((c) => lineas.push(
      `${c.clave}: ${c.cobertura || `${c.filas_con_valor} filas`}, ${c.valores_distintos} distintos,`
      + ` ${c.filas_que_colisionan} colisionan`));
    if (r.sin_clave_de_dedup) lineas.push('Sin clave de deduplicación: se continuó igual.');
    r.advertencias.forEach((a) => lineas.push(
      `${a.grave ? '[!]' : '[.]'} ${a.mensaje}`));
    return lineas.join('\n');
  }

  /* El cuerpo que se manda, armado **una sola vez**.

     R7.2 pide que el resumen de revisión refleje lo que de verdad se va a
     ejecutar. La única forma de garantizarlo es que revisar y ejecutar
     manden el mismo objeto: lo único que cambia entre los dos es la
     bandera `solo_revisar`. Armarlo dos veces empieza igual y diverge con
     el primer cambio que alguien haga de un solo lado. */
  function cuerpoDeIngesta(preguntas, columnaId, extraSav) {
    const canalesElegidos = declaracionDeCanales?.valor() || {};
    const comun = {
      preguntas,
      columna_id: columnaId,
      demograficas: marcadoDemografico(),
      tipo_identificador: tipoId$.value,
      // R-MIX.2 — la columna del ID de respuesta, si se declaró.
      ...($('#columna-respuesta', caja).value
        ? { columna_respuesta: $('#columna-respuesta', caja).value } : {}),
      // R-CAN.1 / R-MIX.4 — los canales que aceptaron las personas nuevas,
      // con su texto. Solo si hay personas nuevas para crear.
      ...(requiereAlta && Object.keys(canalesElegidos).length
        ? { canales_aceptados: canalesElegidos } : {}),
      // Fase 8 — la lista de no respuesta con la que se detectó, para que
      // quede guardada con el estudio y un reproceso sepa qué se decidió.
      ...(diagnostico ? { valores_no_respuesta: listaNoRespuesta() } : {}),
    };
    return datosArchivo.savBase64
      ? { ...comun, archivo_base64: datosArchivo.savBase64, origen: 'sav',
          ...extraSav }
      // La evidencia del paso 4 viaja también con un .csv o un .xlsx: desde
      // la carga mixta (D93) cualquier archivo puede traer personas nuevas.
      : { ...comun,
          filas: calidad.renombrarColumnas(datosArchivo.filas, nombresDeColumnas()),
          origen: datosArchivo.origen || undefined, ...extraSav };
  }

  function enviarIngesta(cuerpo, avance) {
    if (datosArchivo.savBase64) {
      const opciones = {
        alSubir: (f) => (f < 1
          ? avance?.medido('Subiendo al servidor', f)
          : avance?.abierto('Ingestando en el servidor…',
              'Se leen las respuestas, se resuelve cada individuo y se '
              + 'calculan los embeddings. Con archivos grandes tarda.')),
      };
      return api.cargas.ingestar(encuesta.id, cuerpo, opciones);
    }
    avance?.abierto('Ingestando en el servidor…',
      'Se resuelve cada individuo y se calculan los embeddings. '
      + 'Con archivos grandes tarda.');
    return api.cargas.ingestarFilas(encuesta.id, cuerpo);
  }

  async function correr() {
    const alerta$ = avisarEnIngesta('');
    const columnaId = $('#columna-id', caja).value;
    if (!datosArchivo.filas.length && !datosArchivo.savBase64) {
      avisarEnIngesta(alerta('Cargá primero el archivo de respuestas.'));
      return;
    }
    if (!columnaId) {
      avisarEnIngesta(alerta('Elegí la columna que identifica al respondente.'));
      return;
    }
    exigirCompletas = true;
    filasDeVariables().forEach(marcarFaltantes);
    const falta = loQueFalta();
    if (falta) {
      avisarEnIngesta(alerta(falta));
      return;
    }
    // Fase 8 — con las decisiones de normalización elegidas y el texto
    // original del archivo, que la ingesta guarda junto al editado.
    const preguntas = preguntasAEnviar();

    // R-MAP.3 — los valores sin mapear se avisan **antes** de ingestar, con
    // cuánta gente afecta cada uno. Se puede seguir igual —un `99` de no
    // respuesta no se mapea a ninguna categoría y está bien que así sea—,
    // pero de forma consciente: descubrirlo semanas después en una cuota que
    // no cierra es lo que este aviso existe para evitar.
    const pendientes = valoresSinMapear();
    if (pendientes.length && !(await confirmarPendientes(pendientes))) return;

    let extraSav = {};
    if (requiereAlta) {
      try {
        extraSav = cuerpoDeAltaSav();
      } catch (error) {
        avisarEnIngesta(alerta(error.message));
        return;
      }
    }

    const cuerpo = cuerpoDeIngesta(preguntas, columnaId, extraSav);

    // R7.2 — el paso de revisión. Importar es lo menos reversible que hace
    // el sistema; diez segundos de mirar el resumen es la última
    // oportunidad de ver que la columna de identidad está mal elegida
    // antes de crear miles de duplicados.
    if (!(await revisarAntesDeImportar(cuerpo))) return;

    // R-ING.1 — desde el «Confirmar», el modal queda bloqueado y dice que
    // trabaja, antes de cualquier pedido (las temáticas incluidas). Avance
    // para los dos caminos, no solo para el `.sav`: la espera larga es la
    // del servidor —crear y resolver a cada individuo— y esa la tiene igual
    // un `.csv`.
    const enCurso = bloquearModal(caja);
    const avance = panelDeAvance(
      alerta$,
      datosArchivo.savBase64
        ? { name: 'archivo .sav', size: datosArchivo.savBase64.length * 0.75 }
        : { name: `${datosArchivo.filas.length} fila(s)`, size: 0 });
    avance.abierto(PREPARANDO, NOTA_PREPARANDO);
    const indicadorPie = indicarProcesando([alertaPie$]);
    caja.scrollTop = 0;

    /* R-TEM.4 — las temáticas revisadas se guardan antes de encolar, por el
       mismo camino con el que se editan después. Si no se pudieran guardar,
       la carga sigue igual: las temáticas no son razón para frenarla, y se
       completan desde la sección Cargas. */
    if (esCarga && tematicasAGuardar) {
      try {
        await api.cargas.guardarTematicas(encuesta.id, tematicasAGuardar);
      } catch (error) {
        toast(`No se guardaron las temáticas (${error.message}). La carga sigue; `
          + 'agregalas desde la sección Cargas.', 'err');
      }
    }

    try {
      const resultado = await enviarIngesta({
        ...cuerpo,
        ...(confirmarRepetido ? { confirmar_archivo_repetido: true } : {}),
        ...(excluirNoConvocados ? { excluir_no_convocados: true } : {}),
      }, avance);
      indicadorPie.quitar();
      avance.medido('Encolada', 0);
      enCurso.soltar();
      confirmada = true;
      cerrarModal();
      // R-ASYNC.1 — confirmar ya no espera el resultado: la carga quedó
      // guardada y partida en lotes, y lo que sigue es mirar cómo avanza.
      // Con una base real esto es la diferencia entre terminar y cortar por
      // timeout a mitad de camino.
      // El alta de personas pasa en la ruta, **antes** de encolar, así que
      // su resultado viene en esta respuesta y no en el resumen que
      // consolidan los lotes. Si se descarta acá, una carga que creó 1131
      // personas termina mostrando «Personas: 0» y parece que no hizo nada.
      const creacion = resultado.creacion_de_individuos;
      if (creacion) {
        toast(`Se dieron de alta ${creacion.resumen.creados} persona(s).`, 'ok');
      }
      await seguirIngesta(resultado.trabajo_id, {
        avance: panelDeAvance(cajaDeAvance(),
                              { name: `${resultado.filas_total} fila(s) en `
                                      + `${resultado.lotes_total} lote(s)`,
                                size: 0 }),
        esCarga, alTerminar, creacion,
      });
      // La pantalla que abrió la carga (Panelistas o la encuesta) muestra
      // enseguida a la gente recién incorporada.
      await alTerminar?.();
    } catch (error) {
      avance.cerrar();
      indicadorPie.quitar();
      enCurso.soltar();
      mostrarErrorDeIngesta(error);
    }
  }
}


/* ── R-ASYNC.3 · El resumen consolidado ──────────────────────────────

   Es el mismo que mostraba la ingesta sincrónica, y a propósito: lo que
   cambió es cuándo llega, no qué dice. Se extrajo a una función porque ahora
   lo llaman dos lugares —el final del seguimiento y la reanudación de una
   carga que terminó mientras la pestaña estaba cerrada—. */
function mostrarResumenDeIngesta(resultado, esCarga, titulo = 'Ingesta terminada') {
  resultado = resultado || {};
  // R8.9 — un reproceso corre por la misma vía y se sigue igual, pero su
  // resumen es otro: qué se re-embebió, qué quedó igual y qué se borró.
  // D78 — borrar una carga también corre por la vía diferida.
  if (resultado.operacion === 'borrado_carga') {
    mostrarResultado('Carga borrada', [
      ['Personas dadas de baja', resultado.personas_dadas_de_baja || 0],
      ['Personas conservadas', resultado.personas_conservadas || 0],
    ], 'Se borraron todas las respuestas del estudio. Las personas conservadas '
      + 'perdieron el vínculo con la carga y sus respuestas de ella; las bajas '
      + 'se avisaron a los otros sistemas que usan la bóveda.');
    return;
  }
  if (resultado.operacion === 'reproceso') {
    mostrarResultado('Reproceso terminado', [
      ['Re-embebidas', resultado.reembebidas || 0],
      ['Sin cambios, no se tocaron', resultado.sin_cambios || 0],
      ['Borradas del store semántico', resultado.borradas || 0],
      ['Sin uso semántico vigente', resultado.sin_consentimiento_reproceso || 0, true],
    ], [
      'Solo se re-embebieron las respuestas cuyo texto cambió.',
      resultado.sin_consentimiento_reproceso
        ? `${resultado.sin_consentimiento_reproceso} respuesta(s) no se re-embebieron porque la persona ya no tiene uso semántico vigente.`
        : null,
    ].filter(Boolean).join(' '));
    return;
  }
  mostrarResultado(titulo, [
        ['Respuestas escritas', resultado.respuestas_escritas],
        ['Personas', resultado.personas],
        // Fase 8 — lo que la normalización dejó afuera, por motivo.
        ...(resultado.descartadas_no_marcadas
          ? [['No marcadas, descartadas', resultado.descartadas_no_marcadas]] : []),
        ...(resultado.descartadas_no_respuesta
          ? [['No respuesta, descartadas', resultado.descartadas_no_respuesta]] : []),
        ['Sin mapear', (resultado.sin_mapear || []).length, true],
        ['Sin consentimiento', (resultado.sin_consentimiento || []).length, true],
        ...(resultado.creacion_de_individuos ? [
          ['Personas creadas', resultado.creacion_de_individuos.resumen.creados],
          ['Sin consentimiento',
           resultado.creacion_de_individuos.resumen.sin_consentimiento, true],
          ['Identificador inválido',
           resultado.creacion_de_individuos.resumen.identificadores_invalidos || 0, true],
        ] : []),
        // Addendum de R3.9: la ingesta ahora incorpora al panel y registra
        // la participación. Son cifras que cambian la composición y la tasa
        // de respuesta de la ola, así que se muestran siempre.
        // R3.13.f — en una carga sin panel no se informan, porque no se
        // crean: mostrarlas en cero sugeriría que algo falló.
        ...(esCarga ? [] : [
          ['Nuevos miembros del panel', resultado.membresias_nuevas || 0],
          ['Ya eran miembros', resultado.membresias_existentes || 0],
          ['Con baja en el panel', (resultado.membresias_en_baja || []).length, true],
          ['Participaciones nuevas', resultado.participaciones_nuevas || 0],
          ['Participaciones actualizadas', resultado.participaciones_actualizadas || 0],
        ]),
        // Addendum de R3.9: qué quedó fuera del store semántico por ser
        // demográfico, y qué no se pudo volcar a la bóveda por discrepar.
        ['Variables demográficas excluidas', (resultado.excluidas_por_demografica || []).length],
        ['Datos completados en la bóveda', resultado.demograficos_completados || 0],
        ['Discrepancias con la ficha', (resultado.discrepancias_demograficas || []).length, true],
      ], [
        resultado.sin_clave_de_dedup
          ? 'Esta carga se hizo sin clave de deduplicación —ni documento, ni correo, ni nombre con fecha de nacimiento—: se decidió continuar igual en la revisión. Una carga futura con la misma gente va a crear registros duplicados.'
          : null,
        resultado.creacion_de_individuos?.aviso_sin_consentimiento?.mensaje,
        resultado.creacion_de_individuos?.aviso_sin_la_otra_finalidad?.mensaje,
        (resultado.creacion_de_individuos?.identificadores_invalidos || []).length
          ? `${resultado.creacion_de_individuos.identificadores_invalidos.length} fila(s) tienen un identificador sin ninguna letra ni dígito («.....», «-----»): no se creó ninguna persona con ellas.`
          : null,
        (resultado.sin_mapear || []).length
          ? `${resultado.sin_mapear.length} fila(s) no se pudieron vincular a ningún panelista: ${resumirSinMapear(resultado)}.`
          : null,
        resultado.alias_registrados
          ? `Se registró el id de esta plataforma para ${resultado.alias_registrados} persona(s): la próxima carga de este estudio ya no va a necesitar el documento ni el correo.`
          : null,
        (resultado.sin_consentimiento || []).length
          ? `${resultado.sin_consentimiento.length} panelista(s) quedaron fuera por no tener uso semántico vigente.`
          : null,
        resultado.membresias_nuevas
          ? `${resultado.membresias_nuevas} persona(s) respondieron sin ser miembros del panel y quedaron incorporadas: ahora entran en el muestreo y en la composición.`
          : null,
        (resultado.membresias_en_baja || []).length
          ? `${resultado.membresias_en_baja.length} persona(s) respondieron pero tienen la membresía dada de baja en este panel. No se reactivó sola: si corresponde reincorporarlas, hay que hacerlo desde el panel.`
          : null,
        (resultado.excluidas_por_demografica || []).length
          ? `No se ingestaron al store semántico, por estar marcadas como demográficas: ${resultado.excluidas_por_demografica.join(', ')}.`
          : null,
        (resultado.discrepancias_demograficas || []).length
          ? `${resultado.discrepancias_demograficas.length} dato(s) del archivo difieren de lo que ya estaba en la ficha del panelista y no se pisaron: ${resumirDiscrepancias(resultado.discrepancias_demograficas)}. El archivo de un estudio no es autoridad sobre la ficha; revisalo desde Panelistas.`
          : null,
        // R-MAP.3 — por atributo, qué valor se mapeó y cuál quedó sin
        // mapear. Es el informe que cierra el círculo: lo que la pantalla
        // avisó antes de ingestar, confirmado con lo que realmente pasó.
        resumirMapeo(resultado.mapeo_de_categorias),
      ].filter(Boolean).join(' '));
}


/* ── R-ASYNC.3 · Seguir una carga en diferido ────────────────────────

   La ingesta ya no termina dentro de la request: confirmar devuelve un
   trabajo y el avance se consulta. Esta función es la que mira.

   **El estado vive en la base y no acá.** Esta pantalla solo pregunta: si se
   cierra la pestaña, la carga sigue, y al volver se la encuentra con
   `reanudarIngesta()`. Guardar el progreso en el cliente habría sido más
   simple y habría perdido exactamente lo que el requisito pide. */
const MS_ENTRE_CONSULTAS = 2000;

/* Dónde se pinta el avance. La ficha de la encuesta tiene su `#resultado`;
   la pantalla de panelistas, desde donde se abre una carga sin panel, no
   tiene ninguno, y el modal donde estaba el formulario ya se cerró. Pintar
   en un nodo suelto dejaría al analista mirando una pantalla quieta
   mientras la carga avanza, que es exactamente lo que esta entrega vino a
   arreglar. */
function cajaDeAvance() {
  // En el documento, no en lo de este módulo: a la ingesta la abren también
  // Panelistas y Cargas.
  let caja = document.getElementById('resultado');
  if (!caja) {
    caja = document.createElement('div');
    caja.id = 'resultado';
    const main = document.querySelector('main') || document.body;
    main.prepend(caja);
  }
  return caja;
}

function duracion(segundos) {
  if (segundos === null || segundos === undefined) return '';
  if (segundos < 60) return `${Math.round(segundos)} s`;
  const minutos = Math.round(segundos / 60);
  return minutos < 60 ? `${minutos} min`
    : `${Math.floor(minutos / 60)} h ${minutos % 60} min`;
}

async function seguirIngesta(trabajoId, { avance, esCarga, alTerminar,
                                          creacion }) {
  let estado = null;
  // D92 · R-CAN-C.4/5 — mientras corre: cerrar la ventana no la detiene, y
  // «Detener ingesta» sí (con confirmación).
  const control = document.createElement('div');
  control.className = 'control-ingesta';
  control.id = 'control-ingesta';
  cajaDeAvance().appendChild(control);
  let deteniendo = false;
  const pintarControl = (e) => {
    if (!e.aviso_cerrar) { control.innerHTML = ''; return; }
    control.innerHTML = `<p class="small muted" id="aviso-cerrar">${esc(e.aviso_cerrar)}</p>
      ${e.detenible ? `<button class="btn btn-outline btn-sm" id="detener-ingesta"
        ${deteniendo ? 'disabled' : ''}>Detener ingesta</button>` : ''}`;
    const boton = $('#detener-ingesta', control);
    if (boton) {
      boton.onclick = async () => {
        const ok = await confirmar({
          titulo: 'Detener la ingesta',
          cuerpo: `<p>Los lotes que todavía no empezaron <strong>no se procesan</strong>;
            el que está en curso termina. Lo que ya entró, queda.</p>
            <p class="small muted">Después se puede reanudar, o borrar lo cargado.</p>`,
          textoOk: 'Detener ingesta' });
        if (!ok) return;
        deteniendo = true;
        boton.disabled = true;
        try {
          await api.ingestas.detener(trabajoId);
        } catch (error) {
          deteniendo = false;
          toast(error.message, 'error');
        }
      };
    }
  };
  try {
    for (;;) {
      estado = await api.ingestas.ver(trabajoId);
      const restante = estado.segundos_restantes;
      // Un borrado de carga reparte personas, no filas del archivo.
      const unidad = estado.operacion === 'borrado_carga' ? 'persona(s)' : 'fila(s)';
      avance.medido(
        `${estado.estado_etiqueta} · ${estado.filas_procesadas} de ${estado.filas_total} ${unidad}`
        + (restante ? ` · faltan ~${duracion(restante)}` : ''),
        (estado.porcentaje || 0) / 100);
      pintarControl(estado);
      // Detenida con un lote todavía en curso: se espera a que termine para
      // decir cuántos entraron.
      if (estado.terminal && !estado.lotes_en_curso) break;
      // D101 · R-ENV.2 — sin progreso: se deja de esperar y se ofrece qué hacer.
      if (estado.trabado) {
        control.remove();
        avance.cerrar();
        avisarDeTrabado(estado, {
          alReanudar: () => reanudarIngesta(trabajoId, { esCarga, alTerminar }),
          alCerrar: () => alTerminar?.() });
        return estado;
      }
      await new Promise((listo) => setTimeout(listo, MS_ENTRE_CONSULTAS));
    }
  } finally {
    control.remove();
  }
  avance.cerrar();

  if (estado.estado === 'detenida') {
    avisarDeIngestaDetenida(estado, esCarga, alTerminar);
    return estado;
  }

  const titulo = estado.estado === 'terminada'
    ? 'Ingesta terminada'
    : (estado.estado === 'fallida' ? 'La ingesta falló'
                                   : 'Ingesta terminada con errores');
  // El alta no la hacen los lotes, así que no está en lo que consolidan:
  // se la agrega acá para que el resumen diga la carga entera. Al retomar
  // una carga desde cero —otra pestaña, otro día— no se tiene, y entonces
  // no se muestra: ya pasó y las personas están en Panelistas.
  // La constancia de que se cargó sin clave de dedup viene del plan del
  // trabajo, no de esta pestaña: al retomar la carga otro día también está.
  const resultado = {
    ...(estado.resumen || {}),
    ...(creacion ? { creacion_de_individuos: creacion } : {}),
    sin_clave_de_dedup: Boolean(estado.sin_clave_de_dedup),
  };
  mostrarResumenDeIngesta(resultado, esCarga, titulo);
  if ((estado.fallidos || []).length) avisarDeLotesFallidos(estado, esCarga, alTerminar);
  return estado;
}

/* «Borrar lo cargado» lleva al borrado de carga que ya existe (R-EU.10).
   Import diferido, como el que hace `cargas.js` en sentido contrario. */
async function abrirBorradoDeCarga(carga) {
  const { abrirBorrado } = await import('./cargas.js');
  return abrirBorrado(carga);
}

/* D92 · R-CAN-C.4 — una ingesta detenida: cuántos lotes entraron y cuántos
   no, y las dos salidas: reanudar (vuelve a encolar los cancelados) o borrar
   lo cargado (el borrado de la carga, R-EU.10). */
function avisarDeIngestaDetenida(estado, esCarga, alTerminar) {
  const d = estado.detencion || {};
  const caja = document.createElement('div');
  caja.className = 'alert alert-warn';
  caja.id = 'ingesta-detenida';
  caja.innerHTML = `
    <p><strong>La ingesta se detuvo.</strong>
       Se procesaron <strong>${d.lotes_procesados ?? estado.lotes_ok}</strong> de
       ${estado.lotes_total} lote(s) (${d.filas_procesadas ?? estado.filas_procesadas} de
       ${estado.filas_total} filas); <strong>${d.lotes_sin_procesar ?? 0}</strong>
       quedaron sin procesar. Lo que entró, quedó.</p>
    <div class="toolbar">
      <button class="btn btn-orange btn-sm" id="reanudar-ingesta">Reanudar</button>
      ${estado.destino?.tipo === 'carga' ? `<button class="btn btn-outline btn-sm"
        id="borrar-lo-cargado">Borrar lo cargado</button>` : ''}
    </div>`;
  cajaDeAvance().appendChild(caja);
  $('#reanudar-ingesta', caja).onclick = async () => {
    try {
      const vuelta = await api.ingestas.reanudar(estado.trabajo_id);
      caja.remove();
      toast(`Reencolados ${vuelta.reencolados.length} lote(s).`, 'ok');
      await reanudarIngesta(vuelta.trabajo_id, { esCarga, alTerminar });
    } catch (error) { toast(error.message, 'error'); }
  };
  const borrar$ = $('#borrar-lo-cargado', caja);
  if (borrar$) {
    borrar$.onclick = async () => {
      try {
        abrirBorradoDeCarga(await api.cargas.ver(estado.destino.id));
      } catch (error) { toast(error.message, 'error'); }
    };
  }
}

/* R-ASYNC.4 — qué lote falló, por qué, y el botón para reintentar ése y no
   la carga entera. Los lotes que entraron ya se pagaron en embeddings. */
function avisarDeLotesFallidos(estado, esCarga, alTerminar) {
  const caja = document.createElement('div');
  caja.className = 'alert alert-warn';
  caja.innerHTML = `
    <p><strong>${estado.fallidos.length} lote(s) no entraron.</strong>
       Lo que sí entró quedó guardado: reintentar no lo duplica.</p>
    <ul class="small">
      ${estado.fallidos.map((l) => `
        <li>Lote ${l.indice + 1} · ${l.filas_total} fila(s) ·
            ${esc(l.error || 'sin detalle')}
            ${l.reintentable === false
              ? ' <em>(es un error de datos: reintentarlo no lo arregla)</em>'
              : ''}</li>`).join('')}
    </ul>
    <button class="btn btn-outline btn-sm" id="reintentar-lotes">
      Reintentar los lotes fallidos</button>`;
  cajaDeAvance().appendChild(caja);
  $('#reintentar-lotes', caja).onclick = async () => {
    try {
      const vuelta = await api.ingestas.reintentar(estado.trabajo_id);
      caja.remove();
      toast(`Reencolados ${vuelta.reencolados.length} lote(s).`, 'ok');
      await reanudarIngesta(vuelta.trabajo_id, { esCarga, alTerminar });
    } catch (error) { toast(error.message, 'error'); }
  };
}

/* R8.9 — seguir un trabajo que se acaba de lanzar desde otra pantalla (un
   reproceso). Es lo mismo que retomar una carga: el estado vive en la base. */
export function seguirTrabajo(trabajoId, opciones = {}) {
  return reanudarIngesta(trabajoId, opciones);
}

/* Retomar una carga que ya estaba en curso. Es lo que hace que cerrar la
   pestaña no pierda nada: el trabajo se busca por su destino, no por algo
   que esta pantalla hubiera guardado. */
async function reanudarIngesta(trabajoId, { esCarga, alTerminar } = {}) {
  const avance = panelDeAvance(cajaDeAvance(), { name: 'carga en curso', size: 0 });
  try {
    await seguirIngesta(trabajoId, { avance, esCarga, alTerminar });
    await alTerminar?.();
  } catch (error) {
    avance.cerrar();
    toast(error.message, 'error');
  }
}


/* ── D85 · Convocatoria desde la encuesta ───────────────────────── */

/* R-CF.1 — el estado se cambia en cualquier dirección, desde el detalle o
   desde el listado, y cada cambio queda registrado con quién lo hizo. Lo
   que habilita cada estado lo decide el servidor; esto es solo para que se
   lea junto al selector. */
const EFECTO_DEL_ESTADO = {
  borrador: 'Se convoca y se agregan panelistas; todavía no se envían mensajes.',
  en_campo: 'Se convoca, se agregan panelistas y se envían mensajes.',
  cerrada: 'No se convoca ni se envían mensajes. Se le pueden seguir sumando cargas.',
};

function selectorDeEstado(actual, atributos) {
  return `<select class="fselect" ${atributos} style="width:auto"
      aria-label="Estado de la encuesta">${Object.entries(ESTADO_ETIQUETA).map(([clave, texto]) =>
    `<option value="${clave}" ${clave === actual ? 'selected' : ''}>${esc(texto)}</option>`).join('')}
    </select>`;
}

async function cambiarEstadoDeEncuesta(encuestaId, nuevo, alTerminar) {
  try {
    const salida = await api.encuestas.cambiarEstado(encuestaId, nuevo);
    toast(`Estado: ${ESTADO_ETIQUETA[nuevo] || nuevo}.`, 'ok');
    // R-ALC.3 (D97) — al salir a campo se vuelve a verificar el parámetro.
    if (salida?.aviso_alchemer) toast(salida.aviso_alchemer, 'err');
  } catch (error) {
    toast(error.message, 'err');
  }
  await alTerminar?.();
}

async function abrirHistorialDeEstado(encuestaId) {
  let items = [];
  try {
    ({ items } = await api.encuestas.historialDeEstado(encuestaId));
  } catch (error) {
    toast(error.message, 'err');
    return;
  }
  modal({
    titulo: 'Cambios de estado',
    ancho: '560px',
    cuerpo: items.length ? `<div class="table-wrap"><table id="tabla-historial-estado">
        <thead><tr><th>Cuándo</th><th>De</th><th>A</th><th>Quién</th></tr></thead>
        <tbody>${items.map((c) => `<tr>
          <td class="small">${esc(fechaHora(c.creado_en))}</td>
          <td>${c.estado_anterior ? esc(ESTADO_ETIQUETA[c.estado_anterior] || c.estado_anterior) : '—'}</td>
          <td class="td-strong">${esc(ESTADO_ETIQUETA[c.estado_nuevo] || c.estado_nuevo)}</td>
          <td class="small">${esc(c.actor)}</td></tr>`).join('')}</tbody></table></div>`
      : vacio('Todavía no se cambió el estado de esta encuesta.', '🗒️'),
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
}

/* R-CF.2 — sumar panelistas a mano: uno o una lista pegada, mezclando
   id_persona, correos y celulares. No crea a nadie: pasa por la convocatoria
   de siempre, que deja afuera a la lista negra y a quien no tiene
   consentimiento, y el resultado se informa línea por línea. */
const CLASE_DE_RESULTADO = {
  agregado: 'badge-on', ya_estaba: '', no_corresponde: 'badge-off', ambiguo: 'badge-off',
  en_lista_negra: 'badge-off', sin_consentimiento: 'badge-off', formato_invalido: 'badge-off',
};

function abrirAgregarPanelistas(encuesta, alTerminar) {
  let agrego = false;
  const caja = modal({
    titulo: 'Agregar panelistas',
    ancho: '680px',
    cuerpo: `
      <div id="agregar-alerta"></div>
      <div class="form-group"><label>Una persona por línea</label>
        <textarea class="finput mono" name="lineas" rows="8"
          placeholder="ana.perez@correo.uy&#10;099 123 456&#10;3f2a…-…(id_persona)"></textarea>
        <div class="field-hint">Por <strong>id_persona</strong>, <strong>correo</strong> o
          <strong>celular</strong>, mezclados. No se crea a nadie: quien no está en la
          bóveda se informa como «no corresponde».</div></div>
      <div id="agregar-resultado"></div>`,
    acciones: [
      { texto: 'Cerrar', clase: 'btn-outline', onClick: async () => {
          cerrarModal();
          if (agrego) await alTerminar?.();
        } },
      { texto: 'Agregar', clase: 'btn-orange', onClick: async (c) => {
          const lineas = leerFormulario(c).lineas || '';
          if (!lineas.trim()) {
            $('#agregar-alerta', c).innerHTML = alerta('Pegá al menos una línea.');
            return;
          }
          const enCurso = bloquearModal(c);
          try {
            const salida = await api.encuestas.agregarPanelistas(encuesta.id, lineas);
            $('#agregar-alerta', c).innerHTML = '';
            agrego = agrego || (salida.conteo?.agregado || 0) > 0;
            $('#agregar-resultado', c).innerHTML = pintarAgregados(salida);
          } catch (error) {
            $('#agregar-alerta', c).innerHTML = alerta(error.message);
          } finally {
            enCurso.soltar();
          }
        } },
    ],
  });
  return caja;
}

function pintarAgregados(salida) {
  const conteo = Object.entries(salida.conteo || {}).filter(([, n]) => n);
  return `
    <div class="small" data-conteo-agregados style="margin:.5rem 0">${conteo.map(([clave, n]) =>
      `<span class="badge ${CLASE_DE_RESULTADO[clave] ?? ''}">${n} ${esc(
        (salida.etiquetas || {})[clave] || clave)}</span>`).join(' ')}</div>
    <div class="table-wrap"><table id="tabla-agregados">
      <thead><tr><th>Línea</th><th>Resultado</th></tr></thead>
      <tbody>${(salida.lineas || []).map((l) => `<tr>
        <td class="mono small">${esc(l.linea)}</td>
        <td><span class="badge ${CLASE_DE_RESULTADO[l.resultado] ?? ''}"
          data-resultado="${esc(l.resultado)}">${esc(l.etiqueta)}</span></td></tr>`).join('')}
      </tbody></table></div>`;
}

/* R-CTL.1 — las dos URL completas, una debajo de la otra. La comparación
   es exacta: una diferencia de `http`/`https` o de una barra final tiene que
   verse a simple vista, y en una oración no se ve. */
function dosUrls(urlBoton, urlAlchemer) {
  return `<div class="dos-urls" data-dos-urls>
    <div><span class="small muted">Botón de la plantilla</span>
      <code data-url-boton>${esc(urlBoton || '(sin URL)')}</code></div>
    <div><span class="small muted">URL de Alchemer de la encuesta</span>
      <code data-url-encuesta>${esc(urlAlchemer || '(sin cargar)')}</code></div>
  </div>`;
}

/* R-CF.4 — los mensajes de la encuesta. */
const ETIQUETA_DE_CANAL = { whatsapp: 'WhatsApp', correo: 'Correo' };
/* Un envío queda aceptado (Meta o Workspace lo tomaron) o fallido. Desde
   D98 el webhook de Meta lo lleva a entregado o leído (R-CF.7), y un `failed`
   que llega después lo pasa a fallido: cuenta como no enviado. */
const ESTADO_DE_ENVIO = {
  aceptado: ['Enviado', 'badge-on'],
  entregado: ['Entregado', 'badge-on'],
  leido: ['Leído', 'badge-on'],
  fallido: ['Falló', 'badge-off'],
};
const puedeEnviarMensajes = () => ['admin', 'operaciones'].includes(contexto.actor?.rol);

/* P1 — un contador de la tabla de mensajes es un botón: lleva a la
   convocatoria filtrada por ese mensaje y esos estados. */
function contador(m, campo, estados) {
  const n = m[campo] || 0;
  if (!n) return String(n);
  return `<button type="button" class="btn-link" data-contador="${campo}" data-mensaje="${m.id}"
    data-estados="${estados.join(',')}" title="Ver a quiénes en la convocatoria">${n}</button>`;
}

function porEstado(m) {
  const conteos = m.por_estado || {};
  const partes = ['enviado', 'entregado', 'leido']
    .filter((e) => conteos[e])
    .map((e) => `<button type="button" class="btn-link" data-contador="${e}" data-mensaje="${m.id}"
      data-estados="${e}">${conteos[e]} ${esc(ESTADOS_DE_SEGUIMIENTO[e].toLowerCase())}</button>`);
  return partes.length ? `<div class="td-muted small" data-por-estado>${partes.join(' · ')}</div>`
    : '';
}

async function cargarMensajes(encuesta) {
  const contenedor = $('#mensajes');
  if (!contenedor) return;
  let items = [];
  try {
    ({ items } = await api.mensajes.listar(encuesta.id));
  } catch (error) {
    contenedor.innerHTML = alerta(error.message);
    return;
  }
  const enviable = encuesta.estado === 'en_campo';
  contenedor.innerHTML = `${!enviable ? `<p class="small muted" id="mensajes-sin-campo"
      style="padding:.6rem 1.5rem 0">Los mensajes se envían con la encuesta <strong>en
      campo</strong>. ${encuesta.estado === 'cerrada' ? 'Está cerrada.' : 'Está en borrador.'}</p>` : ''}
    ${items.length ? `<div class="table-wrap"><table id="tabla-mensajes">
      <thead><tr><th>Mensaje</th><th>Canal</th><th class="num">Lo recibieron</th>
        <th class="num">Fallidos</th><th>Último envío</th><th></th></tr></thead>
      <tbody>${items.map((m) => `<tr data-mensaje="${m.id}">
        <td class="td-strong">${esc(m.nombre)}</td>
        <td class="small">${esc(ETIQUETA_DE_CANAL[m.canal] || m.canal)}${m.boton === 'flow'
            ? ' <span class="badge badge-user" data-mensaje-flow>Flow</span>' : ''}
          <div class="td-muted small mono">${esc(m.canal === 'correo' ? m.asunto
            : `${m.plantilla} · ${m.plantilla_idioma || ''}`)}</div></td>
        <td class="num">${contador(m, 'recibieron', LO_RECIBIERON)}</td>
        <td class="num">${contador(m, 'fallidos', ['fallido'])}</td>
        <td class="small">${m.ultimo_envio ? esc(fechaHora(m.ultimo_envio)) : '—'}
          ${porEstado(m)}</td>
        <td class="right"><div class="toolbar" style="justify-content:flex-end">
          ${puedeEnviarMensajes() ? `<button class="btn btn-orange btn-sm" data-enviar-mensaje="${m.id}"
            ${enviable ? '' : 'disabled title="La encuesta no está en campo"'}>Enviar…</button>` : ''}
          ${puedeEnviarMensajes() && m.canal === 'whatsapp' ? `<button class="btn btn-outline btn-sm"
            data-prueba-mensaje="${m.id}" title="A un número de prueba: no es un panelista y no cuenta"
            >Enviar prueba</button>` : ''}
          ${m.recibieron || m.fallidos ? `<button class="btn btn-outline btn-sm"
            data-lanzamientos="${m.id}">Envíos</button>` : ''}
          ${puedeEditarEstudio() ? `<button class="btn btn-outline btn-sm" data-editar-mensaje="${m.id}">Editar</button>` : ''}
          ${puedeEditarEstudio() && !m.recibieron && !m.fallidos
            ? `<button class="btn btn-outline btn-sm texto-peligro" data-borrar-mensaje="${m.id}">Borrar</button>` : ''}
        </div></td></tr>`).join('')}</tbody></table></div>`
      : `<p class="small muted" style="padding:1rem 1.5rem">Todavía no hay mensajes. Cada uno
         tiene un nombre (invitación, recordatorio, agradecimiento) y sale por WhatsApp, con una
         plantilla aprobada por Meta, o por correo.</p>`}`;
  const porId = Object.fromEntries(items.map((m) => [String(m.id), m]));
  $$('[data-enviar-mensaje]', contenedor).forEach((b) => {
    b.onclick = () => abrirEnvioDeMensaje(encuesta, porId[b.dataset.enviarMensaje]);
  });
  // P1 — cada contador lleva a la convocatoria filtrada por ese estado.
  $$('[data-contador]', contenedor).forEach((b) => {
    b.onclick = () => filtrarPorMensaje(encuesta, b.dataset.mensaje,
                                        b.dataset.estados.split(','));
  });
  $$('[data-lanzamientos]', contenedor).forEach((b) => {
    b.onclick = () => abrirLanzamientos(encuesta, porId[b.dataset.lanzamientos]);
  });
  $$('[data-prueba-mensaje]', contenedor).forEach((b) => {
    b.onclick = () => abrirPrueba(encuesta, porId[b.dataset.pruebaMensaje]);
  });
  $$('[data-editar-mensaje]', contenedor).forEach((b) => {
    b.onclick = () => abrirMensaje(encuesta, porId[b.dataset.editarMensaje]);
  });
  $$('[data-borrar-mensaje]', contenedor).forEach((b) => {
    b.onclick = async () => {
      const mensaje = porId[b.dataset.borrarMensaje];
      const ok = await confirmar({
        titulo: 'Borrar el mensaje',
        cuerpo: `<p>Se borra «${esc(mensaje.nombre)}». Todavía no se le envió a nadie.</p>`,
        textoOk: 'Borrar',
      });
      if (!ok) return;
      try {
        await api.mensajes.borrar(encuesta.id, mensaje.id);
        toast('Mensaje borrado.', 'ok');
      } catch (error) {
        toast(error.message, 'err');
      }
      await cargarMensajes(encuesta);
    };
  });
  // Un envío que quedó en curso —otra pestaña, un refresco— se sigue acá:
  // el estado vive en la base.
  for (const m of items) {
    // eslint-disable-next-line no-await-in-loop
    const { items: trabajos } = await api.ingestas.listar(
      { destino_tipo: 'mensaje', destino_id: m.id, limite: 1 }).catch(() => ({ items: [] }));
    const ultimo = (trabajos || [])[0];
    if (ultimo && !ultimo.terminal) {
      seguirEnvio(ultimo.trabajo_id, m, () => recargarConvocatoria(encuesta));
      break;
    }
  }
}

async function recargarConvocatoria(encuesta) {
  await Promise.all([
    cargarMensajes(encuesta),
    cargarParticipacion(encuesta.id, { respondentes: esDeCarga(encuesta) }),
  ]);
}

/* El modal de un mensaje. WhatsApp: se elige una plantilla aprobada y qué va
   en cada parámetro de su texto; el botón de URL lleva el id_persona. Si el
   botón no lleva a la URL de Alchemer de la encuesta, el servidor avisa
   antes de guardar (409 `url_distinta`) y guardar igual es una casilla:
   adentro de un modal, un `confirmar()` lo cerraría. */
async function abrirMensaje(encuesta, mensaje = null) {
  let plantillas = [];
  let fuentes = {};
  let avisosPlantillas = [];
  try {
    const salida = await api.mensajes.plantillas();
    plantillas = salida.plantillas || [];
    fuentes = salida.fuentes_de_parametro || {};
    avisosPlantillas = salida.avisos || [];
  } catch (error) {
    avisosPlantillas = [error.message];
  }
  const canal = mensaje?.canal || 'whatsapp';
  const actual = mensaje?.plantilla
    ? JSON.stringify([mensaje.plantilla, mensaje.plantilla_idioma]) : '';
  const caja = modal({
    titulo: mensaje ? `Mensaje · ${mensaje.nombre}` : 'Nuevo mensaje',
    ancho: '680px',
    cuerpo: `
      <div id="mensaje-alerta"></div>
      <div class="form-row">
        <div class="form-group"><label>Nombre</label>
          <input type="text" name="nombre" value="${esc(mensaje?.nombre || '')}"
                 placeholder="Invitación, Recordatorio 1, Gracias…" /></div>
        <div class="form-group"><label>Canal</label>
          <select class="fselect" name="canal" id="mensaje-canal">
            ${Object.entries(ETIQUETA_DE_CANAL).map(([clave, texto]) =>
              `<option value="${clave}" ${clave === canal ? 'selected' : ''}>${texto}</option>`).join('')}
          </select></div>
      </div>
      <div data-seccion="whatsapp">
        ${avisosPlantillas.map((a) => alerta(a, 'warn')).join('')}
        <div class="form-group"><label>Plantilla aprobada</label>
          <select class="fselect" id="mensaje-plantilla">
            <option value="">— elegir —</option>
            ${plantillas.map((p) => {
              const valor = JSON.stringify([p.nombre, p.idioma]);
              return `<option value="${esc(valor)}" data-boton="${esc(p.boton || '')}"
                ${valor === actual ? 'selected' : ''}>${esc(p.nombre)} · ${esc(p.idioma)} · ${esc(
                p.boton_etiqueta || 'Solo texto')}${p.no_soportada
                ? ' · encabezado no soportado' : ''}</option>`;
            }).join('')}
          </select>
          <div class="field-hint">Solo se listan las aprobadas por Meta. El botón de URL
            lleva al panelista a la encuesta en Alchemer con su id_persona al final; el de
            Flow abre la encuesta adentro de WhatsApp, con el id_persona como
            <code>flow_token</code>. Para un Flow, además, tiene que estar publicado.</div></div>
        <div id="mensaje-plantilla-detalle"></div>
      </div>
      <div data-seccion="correo">
        <div class="form-group"><label>Asunto</label>
          <input type="text" name="asunto" value="${esc(mensaje?.asunto || '')}" /></div>
        <div class="form-group"><label>Cuerpo</label>
          <textarea class="finput" name="cuerpo" rows="7">${esc(mensaje?.cuerpo || '')}</textarea>
          <div class="field-hint"><code>{nombre}</code>, <code>{encuesta}</code> y
            <code>{enlace}</code> se reemplazan al enviar. El enlace es la URL de Alchemer con
            el id_persona; si el cuerpo no lo trae, se agrega al final. Sale por Google
            Workspace, a quien aceptó el correo como canal.</div></div>
      </div>
      <label class="check" id="confirmar-url" style="display:none">
        <input type="checkbox" name="confirmar_url_distinta" />
        <span>Guardar igual: el botón no lleva a la URL de Alchemer de esta encuesta.</span></label>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Guardar', clase: 'btn-orange', onClick: async (c) => {
          const datos = leerFormulario(c);
          const elegida = $('#mensaje-plantilla', c).value;
          const [plantilla, idioma] = elegida ? JSON.parse(elegida) : [null, null];
          const cuerpo = {
            nombre: datos.nombre, canal: datos.canal,
            ...(datos.canal === 'whatsapp' ? {
              plantilla, plantilla_idioma: idioma,
              // R-CTL.3 — un texto fijo viaja con su valor.
              parametros: $$('[data-parametro]', c).map((s) => (s.value === 'texto_fijo'
                ? { fuente: 'texto_fijo',
                    valor: $(`[data-texto-fijo="${s.dataset.parametro}"]`, c).value.trim() }
                : s.value)),
            } : { asunto: datos.asunto, cuerpo: datos.cuerpo }),
            confirmar_url_distinta: !!$('[name="confirmar_url_distinta"]', c).checked,
          };
          const enCurso = bloquearModal(c);
          try {
            const salida = mensaje
              ? await api.mensajes.editar(encuesta.id, mensaje.id, cuerpo)
              : await api.mensajes.crear(encuesta.id, cuerpo);
            enCurso.soltar();
            cerrarModal();
            toast(['Mensaje guardado.', ...(salida.avisos || [])].join(' '),
                  (salida.avisos || []).length ? 'warn' : 'ok');
            await cargarMensajes(encuesta);
          } catch (error) {
            enCurso.soltar();
            $('#mensaje-alerta', c).innerHTML = alerta(error.message,
              error.detalle?.motivo === 'url_distinta' ? 'warn' : 'error')
              + (error.detalle?.motivo === 'url_distinta'
                ? dosUrls(error.detalle.url_boton, error.detalle.url_alchemer) : '');
            if (error.detalle?.motivo === 'url_distinta') {
              $('#confirmar-url', c).style.display = '';
            }
          }
        } },
    ],
  });

  const pintarCanal = () => {
    const elegido = $('#mensaje-canal', caja).value;
    $$('[data-seccion]', caja).forEach((s) => {
      s.style.display = s.dataset.seccion === elegido ? '' : 'none';
    });
  };
  const pintarPlantilla = () => {
    const valor = $('#mensaje-plantilla', caja).value;
    const p = plantillas.find((x) => JSON.stringify([x.nombre, x.idioma]) === valor);
    $('[name="confirmar_url_distinta"]', caja).checked = false;
    $('#confirmar-url', caja).style.display = 'none';
    if (!p) { $('#mensaje-plantilla-detalle', caja).innerHTML = ''; return; }
    const previos = mensaje && valor === actual ? mensaje.parametros : [];
    const fuenteDe = (p) => (p && typeof p === 'object' ? p.fuente : p);
    const esFlow = p.boton === 'flow';
    const boton = esFlow ? null : p.boton_url;
    const otraUrl = boton && encuesta.url_alchemer && boton.base !== encuesta.url_alchemer;
    $('#mensaje-plantilla-detalle', caja).innerHTML = `
      <dl class="kv">
        ${p.cuerpo ? `<dt>Texto</dt><dd class="small">${esc(p.cuerpo)}</dd>` : ''}
        <dt>Botón</dt><dd data-boton-url data-tipo-boton="${esc(p.boton || '')}">${esFlow
          ? `<span class="badge badge-user">Flow</span> ${esc(p.texto_boton || '')}
             <span class="td-muted small mono">${esc(p.flow_id || '')}</span>
             <div class="td-muted small">Lleva el id_persona como <code>flow_token</code>:
               las respuestas que se bajen de Meta mapean directo.</div>`
          : boton
          ? `${esc(boton.texto || '')} → <span class="mono small">${esc(boton.base || boton.url)}</span>${
            boton.dinamico ? '<span class="td-muted small"> + id_persona</span>' : ''}`
          : '<span class="muted">sin botón</span>'}</dd>
      </dl>
      ${p.no_soportada ? `<div data-encabezado-no-soportado>${alerta(p.no_soportada)}</div>` : ''}
      ${otraUrl ? alerta('El botón de la plantilla no lleva a la URL de Alchemer de la '
        + 'encuesta. Al enviar se vuelve a comparar, y si siguen distintas el envío se '
        + 'bloquea.', 'warn') + dosUrls(boton.base, encuesta.url_alchemer) : ''}
      ${!encuesta.url_alchemer && boton ? alerta('La encuesta todavía no tiene su URL de '
        + 'Alchemer: cargala en «Datos del estudio» para comprobar el botón.', 'warn') : ''}
      ${Array.from({ length: p.parametros_cuerpo || 0 }, (_, i) => `
        <div class="form-group"><label>Parámetro {{${i + 1}}} del texto</label>
          <select class="fselect" data-parametro="${i}">
            ${Object.entries(fuentes).map(([clave, texto]) =>
              `<option value="${esc(clave)}" ${fuenteDe(previos[i]) === clave ? 'selected' : ''}>${esc(texto)}</option>`).join('')}
          </select>
          <input type="text" class="finput" data-texto-fijo="${i}" maxlength="200"
            placeholder="hasta el viernes 14 · ganás 200 puntos"
            value="${esc(typeof previos[i] === 'object' && previos[i] ? previos[i].valor : '')}"
            style="margin-top:.35rem;${fuenteDe(previos[i]) === 'texto_fijo' ? '' : 'display:none'}" />
          </div>`).join('')}`;
    // R-CTL.3 — el texto fijo se escribe al lado de su parámetro.
    $$('[data-parametro]', caja).forEach((s) => {
      s.onchange = () => {
        $(`[data-texto-fijo="${s.dataset.parametro}"]`, caja).style.display =
          s.value === 'texto_fijo' ? '' : 'none';
      };
    });
  };
  $('#mensaje-canal', caja).onchange = pintarCanal;
  $('#mensaje-plantilla', caja).onchange = pintarPlantilla;
  pintarCanal();
  pintarPlantilla();
  return caja;
}

/* R-CF.5 — elegir el público, ver a cuántos les llega y quiénes quedan
   afuera (por motivo), y recién ahí enviar. La vista previa sale de la misma
   ruta que envía. El envío corre en lotes: se sigue abajo. */
async function abrirEnvioDeMensaje(encuesta, mensaje) {
  const PUBLICOS = {
    no_enviado: 'No enviado aún',
    todos: 'Todos',
    no_contestaron: 'No contestaron',
    respondieron: 'Respondieron',
  };
  const caja = modal({
    titulo: `Enviar · ${mensaje.nombre}`,
    ancho: '640px',
    cuerpo: `
      <div id="envio-mensaje-alerta"></div>
      <div class="form-group"><label>A quién</label>
        <select class="fselect" id="envio-publico">
          ${Object.entries(PUBLICOS).map(([clave, texto]) =>
            `<option value="${clave}">${texto}</option>`).join('')}
        </select>
        <div class="field-hint">«No enviado aún» no le repite a nadie: un envío que falló
          cuenta como no enviado. «No contestaron» y «Respondieron» miran las respuestas
          ingestadas.</div></div>
      <div id="envio-previa">${cargando('12vh')}</div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Enviar', clase: 'btn-orange', onClick: async (c) => {
          const publico = $('#envio-publico', c).value;
          const enCurso = bloquearModal(c);
          try {
            const salida = await api.mensajes.enviar(encuesta.id, mensaje.id, publico);
            enCurso.soltar();
            cerrarModal();
            toast(`Envío encolado: ${salida.recibiran} destinatario(s).`, 'ok');
            seguirEnvio(salida.trabajo_id, mensaje, () => recargarConvocatoria(encuesta));
          } catch (error) {
            enCurso.soltar();
            if (error.status === 409 && error.detalle?.trabajo_id) {
              cerrarModal();
              toast('Ya hay un envío de este mensaje en curso: se sigue abajo.', 'warn');
              seguirEnvio(error.detalle.trabajo_id, mensaje, () => recargarConvocatoria(encuesta));
              return;
            }
            $('#envio-mensaje-alerta', c).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  const boton = $('.modal-foot .btn-orange', caja);
  const pintar = async () => {
    boton.disabled = true;
    $('#envio-previa', caja).innerHTML = cargando('12vh');
    try {
      const previa = await api.mensajes.previa(encuesta.id, mensaje.id,
                                               $('#envio-publico', caja).value);
      $('#envio-previa', caja).innerHTML = pintarPrevia(previa);
      boton.textContent = `Enviar a ${previa.recibiran}`;
      boton.disabled = !previa.puede_enviar || !!previa.envio_en_curso;
      // D101 — el envío en curso: seguirlo, o intervenirlo si está trabado.
      const enCurso = previa.envio_en_curso;
      const seguir = () => seguirEnvio(enCurso.trabajo_id, mensaje,
                                       () => recargarConvocatoria(encuesta));
      $('[data-ver-envio]', caja)?.addEventListener('click', () => { cerrarModal(); seguir(); });
      $('[data-trabado-reanudar]', caja)?.addEventListener('click', async () => {
        cerrarModal();
        await intervenirTrabado(enCurso.trabajo_id, 'reanudar', { alReanudar: seguir });
      });
      $('[data-trabado-cerrar]', caja)?.addEventListener('click', async () => {
        // La confirmación reemplaza a este modal: al cerrar, se vuelve a abrir
        // con la vista previa nueva (ya sin el envío en curso).
        await intervenirTrabado(enCurso.trabajo_id, 'cerrar', {
          alCerrar: () => abrirEnvioDeMensaje(encuesta, mensaje) });
      });
    } catch (error) {
      $('#envio-previa', caja).innerHTML = alerta(error.message);
    }
  };
  $('#envio-publico', caja).onchange = pintar;
  await pintar();
  return caja;
}

/* D101 · R-ENV.1/2 — el envío en curso, en la vista previa. Si avanza, se
   puede seguir; si está trabado (sin progreso hace rato), se dice desde
   cuándo y se ofrece reanudar lo que falta o cerrarlo. */
function avisoDeEnvioEnCurso(enCurso) {
  if (enCurso.trabado) {
    return `<div class="alert alert-warn" data-envio-trabado>
      El envío en curso de este mensaje <strong>no avanza desde
      ${esc(fechaHora(enCurso.sin_progreso_desde))}</strong> (hace
      ${enCurso.minutos_sin_progreso} min): probablemente se cortó.
      <div class="toolbar" style="margin-top:.5rem">
        <button type="button" class="btn btn-orange btn-sm" data-trabado-reanudar
          >Reanudar lo que falta</button>
        <button type="button" class="btn btn-outline btn-sm" data-trabado-cerrar
          >Cerrarlo</button></div>
      <p class="small" style="margin-top:.4rem">Reanudar no le repite el mensaje a nadie que
        ya lo tenga. Cerrarlo deja lo que falta sin enviar: después se manda con
        «No enviado aún».</p></div>`;
  }
  return `<div class="alert alert-warn" data-envio-en-curso>Ya hay un envío de este mensaje
    en curso. Esperá a que termine para lanzar otro.
    <button type="button" class="btn btn-outline btn-sm" data-ver-envio>Ver su avance</button>
    </div>`;
}

/* D101 · R-ENV.2 — las dos salidas de un trabajo trabado. Lo usan la vista
   previa de un envío y el seguimiento de un envío o una ingesta. */
async function intervenirTrabado(trabajoId, accion, { alReanudar, alCerrar } = {}) {
  if (accion === 'cerrar') {
    const ok = await confirmar({
      titulo: 'Cerrar el trabajo trabado',
      cuerpo: `<p>Lo que falta queda <strong>sin hacer</strong> (los lotes, fallidos) y el
        trabajo se cierra con errores. Lo que ya se hizo, queda.</p>
        <p class="small muted">Queda registrado quién lo cerró y cuándo.</p>`,
      textoOk: 'Cerrarlo' });
    if (!ok) return null;
  }
  try {
    const salida = accion === 'cerrar' ? await api.ingestas.cerrarTrabado(trabajoId)
      : await api.ingestas.reanudarTrabado(trabajoId);
    toast(accion === 'cerrar' ? 'Trabajo cerrado. Quedó registrado.'
      : `Reanudado: ${(salida.reencolados || []).length} lote(s) en cola.`, 'ok');
    await (accion === 'cerrar' ? alCerrar : alReanudar)?.(salida);
    return salida;
  } catch (error) {
    toast(error.message, 'err');
    return null;
  }
}

function avisarDeTrabado(estado, opciones) {
  const caja = modal({
    titulo: 'Este trabajo no avanza',
    ancho: '560px',
    cuerpo: `<p>No hay progreso desde <strong>${esc(fechaHora(estado.sin_progreso_desde))}</strong>
        (hace ${estado.minutos_sin_progreso} min): probablemente se cortó.</p>
      <p class="small">${estado.lotes_ok} de ${estado.lotes_total} lote(s) terminados ·
        ${estado.lotes_pendientes + estado.lotes_en_curso} por hacer.</p>
      <p class="small muted">Reanudar vuelve a encolar lo que falta (en un envío, no se le
        repite a nadie que ya lo tenga). Cerrarlo lo deja terminado con errores.</p>`,
    acciones: [
      { texto: 'Después', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Cerrarlo', clase: 'btn-outline', onClick: async () => {
          cerrarModal();
          await intervenirTrabado(estado.trabajo_id, 'cerrar', opciones);
        } },
      { texto: 'Reanudar', clase: 'btn-orange', onClick: async () => {
          cerrarModal();
          await intervenirTrabado(estado.trabajo_id, 'reanudar', opciones);
        } },
    ],
  });
  caja.dataset.trabado = String(estado.trabajo_id);
  return caja;
}

function pintarPrevia(previa) {
  const excluidos = Object.entries(previa.excluidos || {}).filter(([, n]) => n);
  return `
    <div class="resultado" data-previa>
      <div class="r"><div class="r-num" data-en-el-publico>${previa.en_el_publico}</div>
        <div class="r-label">En el público</div></div>
      <div class="r"><div class="r-num" data-recibiran>${previa.recibiran}</div>
        <div class="r-label">Lo van a recibir</div></div>
      <div class="r ${previa.ya_recibieron ? 'alerta' : ''}"><div class="r-num">${previa.ya_recibieron}</div>
        <div class="r-label">Ya lo recibieron</div></div>
      <div class="r"><div class="r-num">${previa.excluidos_total}</div>
        <div class="r-label">Quedan afuera</div></div>
    </div>
    ${excluidos.length ? `<div class="small" style="margin-top:.75rem" data-excluidos>
      <strong>Por qué quedan afuera.</strong>
      <ul>${excluidos.map(([motivo, n]) => `<li data-motivo="${esc(motivo)}">${n} — ${esc(
        (previa.etiquetas || {})[motivo] || motivo)}</li>`).join('')}</ul></div>` : ''}
    ${(previa.avisos || []).map((a) => alerta(a, 'warn')).join('')}
    ${previa.envio_en_curso ? avisoDeEnvioEnCurso(previa.envio_en_curso) : ''}
    ${(previa.motivos || []).length ? `<div class="alert alert-warn" data-motivos>No se puede
      enviar:<ul>${previa.motivos.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div>` : ''}
    ${previa.urls && !previa.urls.coinciden
      ? dosUrls(previa.urls.url_boton, previa.urls.url_alchemer) : ''}`;
}

/* El avance de un envío: el mismo trabajo diferido que una carga, con su
   propio resumen al terminar. */
async function seguirEnvio(trabajoId, mensaje, alTerminar) {
  const avance = panelDeAvance(cajaDeAvance(), { name: `envío · ${mensaje.nombre}`, size: 0 });
  try {
    let estadoTrabajo;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      estadoTrabajo = await api.ingestas.ver(trabajoId);
      avance.medido(`${estadoTrabajo.estado_etiqueta} · ${estadoTrabajo.filas_procesadas} de `
        + `${estadoTrabajo.filas_total} destinatario(s)`, (estadoTrabajo.porcentaje || 0) / 100);
      if (estadoTrabajo.terminal) break;
      // D101 · R-ENV.2 — sin progreso: se deja de esperar y se ofrece qué hacer.
      if (estadoTrabajo.trabado) {
        avance.cerrar();
        avisarDeTrabado(estadoTrabajo, {
          alReanudar: () => seguirEnvio(trabajoId, mensaje, alTerminar),
          alCerrar: () => alTerminar?.() });
        return;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((listo) => setTimeout(listo, MS_ENTRE_CONSULTAS));
    }
    avance.cerrar();
    const r = estadoTrabajo.resumen || {};
    mostrarResultado(estadoTrabajo.estado === 'terminada' ? 'Envío terminado'
      : 'Envío terminado con errores', [
      ['Enviados', r.enviados ?? 0],
      ['Fallidos', r.fallidos ?? 0, true],
      ['Quedaron afuera al enviar', r.excluidos_al_enviar ?? 0, true],
      ['Ya los tenían', r.salteados ?? 0],
    ], r.fallidos ? `${r.fallidos} envío(s) fallaron. Cuentan como no enviados: «No enviado `
      + 'aún» los vuelve a incluir.' : '');
    await alTerminar?.();
  } catch (error) {
    avance.cerrar();
    toast(error.message, 'err');
  }
}

/* R-SEG.3 (D103) — mandarle un mensaje a una persona de la convocatoria. Es
   el mismo envío que el masivo (vía diferida, mismas reglas, queda en
   `envio` con su trabajo marcado como individual) y la previa sale de la
   misma ruta. Si ya lo recibió, se dice cuándo y en qué estado, y reenviar
   es una casilla: adentro de un modal, un `confirmar()` lo cerraría. */
async function abrirEnvioIndividual(encuestaId, persona, mensajeId) {
  const lista = mensajesDeEncuesta[encuestaId] || [];
  if (!lista.length) return null;
  const inicial = String(mensajeId || lista[0].id);
  const recargar = () => (encuestaEnPantalla?.id === encuestaId
    ? recargarConvocatoria(encuestaEnPantalla) : cargarParticipacion(encuestaId));
  const mensajeElegido = (c) => lista.find((m) => String(m.id) === $('#individual-mensaje', c).value);
  const caja = modal({
    titulo: `Enviar mensaje · ${persona.nombre || 'Sin nombre'}`,
    ancho: '600px',
    cuerpo: `
      <div id="individual-alerta"></div>
      <div class="form-group"><label>Mensaje</label>
        <select class="fselect" id="individual-mensaje">
          ${lista.map((m) => `<option value="${m.id}" ${String(m.id) === inicial ? 'selected' : ''}
            >${esc(m.nombre)} · ${esc(ETIQUETA_DE_CANAL[m.canal] || m.canal)}</option>`).join('')}
        </select>
        <div class="field-hint">Valen las mismas reglas que en el envío a todos: encuesta en
          campo, lista negra, consentimiento, canal aceptado y contacto válido.</div></div>
      <div id="individual-previa">${cargando('10vh')}</div>
      <div id="individual-reenvio"></div>`,
    acciones: [
      { texto: 'Cancelar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Enviar', clase: 'btn-orange', onClick: async (c) => {
          const mensaje = mensajeElegido(c);
          const enCurso = bloquearModal(c);
          try {
            const salida = await api.mensajes.enviarIndividual(
              encuestaId, mensaje.id, persona.id_persona, !!$('#confirmar-reenvio', c)?.checked);
            enCurso.soltar();
            cerrarModal();
            toast(`Envío a ${persona.nombre || 'la persona'} encolado.`, 'ok');
            seguirEnvio(salida.trabajo_id, mensaje, recargar);
          } catch (error) {
            enCurso.soltar();
            if (error.status === 409 && error.detalle?.trabajo_id) {
              cerrarModal();
              toast('Ya hay un envío de este mensaje en curso: se sigue abajo.', 'warn');
              seguirEnvio(error.detalle.trabajo_id, mensaje, recargar);
              return;
            }
            $('#individual-alerta', c).innerHTML = alerta(error.message);
          }
        } },
    ],
  });
  const boton = $('.modal-foot .btn-orange', caja);
  let previa = null;
  const habilitar = () => {
    const reenvio = $('#confirmar-reenvio', caja);
    boton.disabled = !previa || !previa.puede_enviar || !previa.recibiran
      || !!previa.envio_en_curso || (reenvio && !reenvio.checked);
  };
  const pintar = async () => {
    previa = null;
    habilitar();
    $('#individual-previa', caja).innerHTML = cargando('10vh');
    $('#individual-reenvio', caja).innerHTML = '';
    try {
      previa = await api.mensajes.previaIndividual(encuestaId, $('#individual-mensaje', caja).value,
                                                   persona.id_persona);
      $('#individual-previa', caja).innerHTML = previa.recibiran ? pintarPrevia(previa)
        : `<div class="alert alert-warn" data-no-le-llega>No se le puede enviar: ${esc(
          Object.keys(previa.excluidos || {}).map((m) => (previa.etiquetas || {})[m] || m)
            .concat(previa.motivos || []).join(' · ') || 'no está en el público.')}</div>`;
      const ya = previa.ya_recibio;
      if (ya && previa.recibiran) {
        $('#individual-reenvio', caja).innerHTML = `<label class="check small" data-ya-recibio>
          <input type="checkbox" id="confirmar-reenvio" />
          Ya lo recibió el ${esc(fechaHora(ya.enviado_en))} (${esc(ya.estado_etiqueta)}).
          Enviárselo de nuevo.</label>`;
        $('#confirmar-reenvio', caja).onchange = habilitar;
      }
      boton.textContent = ya ? 'Enviar de nuevo' : 'Enviar';
    } catch (error) {
      $('#individual-previa', caja).innerHTML = alerta(error.message);
    }
    habilitar();
  };
  $('#individual-mensaje', caja).onchange = pintar;
  await pintar();
  return caja;
}

/* R-SEG.2 (D104) — los lanzamientos de un mensaje: cuándo, quién, a qué
   público, cuántos destinatarios y cuántos en cada estado. Cada uno abre
   sus destinatarios. */
async function abrirLanzamientos(encuesta, mensaje) {
  const caja = modal({
    titulo: `Envíos · ${mensaje.nombre}`,
    ancho: '920px',
    cuerpo: `<div id="lanzamientos">${cargando('16vh')}</div>`,
    acciones: [{ texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal }],
  });
  const cuerpo = $('#lanzamientos', caja);
  let items = [];
  try {
    ({ items } = await api.mensajes.lanzamientos(encuesta.id, mensaje.id));
  } catch (error) {
    cuerpo.innerHTML = alerta(error.message);
    return caja;
  }
  const lista = () => {
    cuerpo.innerHTML = items.length ? `<div class="table-wrap"><table id="tabla-lanzamientos">
        <thead><tr><th>Cuándo</th><th>Quién</th><th>Público</th>
          <th class="num">Destinatarios</th>
          ${['enviado', 'entregado', 'leido', 'fallido'].map((e) =>
            `<th class="num">${ESTADOS_DE_SEGUIMIENTO[e]}</th>`).join('')}<th></th></tr></thead>
        <tbody>${items.map((l) => `<tr data-lanzamiento="${esc(l.trabajo_id)}">
          <td class="small">${l.creado_en ? esc(fechaHora(l.creado_en)) : 'Antes del seguimiento'}</td>
          <td class="small">${esc(l.lanzado_por || '—')}</td>
          <td class="small">${esc(l.publico_etiqueta || l.publico || '—')}${l.individual
            ? ' <span class="badge" data-individual>individual</span>' : ''}</td>
          <td class="num">${l.destinatarios}</td>
          ${['enviado', 'entregado', 'leido', 'fallido'].map((e) =>
            `<td class="num" data-cuenta="${e}">${(l.por_estado || {})[e] || 0}</td>`).join('')}
          <td class="right"><button class="btn btn-outline btn-sm"
            data-ver-lanzamiento="${esc(l.trabajo_id)}">Destinatarios</button></td>
        </tr>`).join('')}</tbody></table></div>`
      : '<p class="small muted">Este mensaje todavía no se envió.</p>';
    $$('[data-ver-lanzamiento]', cuerpo).forEach((b) => {
      b.onclick = () => destinatarios(items.find((l) => String(l.trabajo_id)
        === b.dataset.verLanzamiento));
    });
  };
  // Los destinatarios de un lanzamiento, con filtros por estado, búsqueda y
  // los fallidos agrupados por motivo.
  const filtro = { estados: [], buscar: '', pagina: 1 };
  const destinatarios = async (lanzamiento) => {
    const consulta = { pagina: filtro.pagina };
    if (filtro.estados.length) consulta.estado = filtro.estados.join(',');
    if (filtro.buscar) consulta.buscar = filtro.buscar;
    let salida;
    try {
      salida = await api.mensajes.destinatarios(encuesta.id, mensaje.id,
                                                lanzamiento.trabajo_id, consulta);
    } catch (error) {
      cuerpo.innerHTML = alerta(error.message);
      return;
    }
    const estadosDeEnvio = Object.entries(ESTADOS_DE_SEGUIMIENTO).filter(([e]) => e !== 'no_enviado');
    cuerpo.innerHTML = `
      <div class="toolbar" style="margin-bottom:.6rem">
        <button class="btn btn-outline btn-sm" data-volver-lanzamientos>‹ Todos los envíos</button>
        <span class="small muted">${lanzamiento.creado_en
          ? esc(fechaHora(lanzamiento.creado_en)) : 'Antes del seguimiento'} ·
          ${esc(lanzamiento.publico_etiqueta || lanzamiento.publico || '')} ·
          ${lanzamiento.destinatarios} destinatario(s)</span>
        ${puedeEnviarMensajes() ? '<button class="btn btn-outline btn-sm" data-csv-destinatarios>Exportar CSV</button>' : ''}
      </div>
      <div class="toolbar" style="margin-bottom:.6rem">
        <input type="search" class="finput" id="buscar-destinatario" style="max-width:240px"
          placeholder="Buscar por nombre o celular" value="${esc(filtro.buscar)}" />
        ${estadosDeEnvio.map(([e, texto]) => `<label class="check small">
          <input type="checkbox" data-estado-destinatario="${e}"
            ${filtro.estados.includes(e) ? 'checked' : ''} /> ${texto}
          (${(salida.por_estado || {})[e] || 0})</label>`).join('')}
      </div>
      ${(salida.fallidos_por_motivo || []).length ? `<div class="small" data-fallidos-por-motivo
        style="margin-bottom:.6rem"><strong>Por qué fallaron.</strong><ul>${
        salida.fallidos_por_motivo.map((g) => `<li data-motivo="${esc(g.motivo)}">${g.personas} —
          ${esc(g.etiqueta)}</li>`).join('')}</ul></div>` : ''}
      ${salida.celular_completo ? '' : `<p class="small muted" data-celular-enmascarado>Los
        celulares van enmascarados: completos los ve quien ve los datos de contacto en la
        ficha.</p>`}
      ${salida.items.length ? `<div class="table-wrap"><table id="tabla-destinatarios">
        <thead><tr><th>Panelista</th><th>${mensaje.canal === 'correo' ? 'Correo' : 'Celular'}</th>
          <th>Estado</th><th>Último cambio</th><th>Motivo</th></tr></thead>
        <tbody>${salida.items.map((d) => `<tr data-destinatario="${esc(d.id_persona)}">
          <td class="td-strong">${esc(d.nombre || 'Sin nombre')}</td>
          <td class="mono small">${esc(d.contacto || '—')}</td>
          <td><span class="badge ${CLASE_DE_SEGUIMIENTO[d.estado] || ''}"
            data-estado="${esc(d.estado)}">${esc(d.estado_etiqueta)}</span></td>
          <td class="small">${esc(fechaHora(d.actualizado_en))}</td>
          <td class="small" title="${esc(d.error || '')}">${esc(d.motivo_etiqueta || '—')}</td>
        </tr>`).join('')}</tbody></table></div>
        <div class="paginacion"><span class="p-info small muted">Página ${salida.pagina} de
          ${salida.paginas} · ${salida.total} destinatario(s)</span>
          <div class="toolbar">
            <button class="btn btn-outline btn-sm" data-pagina-destinatarios="${salida.pagina - 1}"
              ${salida.pagina <= 1 ? 'disabled' : ''}>‹ Anterior</button>
            <button class="btn btn-outline btn-sm" data-pagina-destinatarios="${salida.pagina + 1}"
              ${salida.pagina >= salida.paginas ? 'disabled' : ''}>Siguiente ›</button></div></div>`
        : '<p class="small muted">Nadie cumple la búsqueda o los filtros.</p>'}`;
    $('[data-volver-lanzamientos]', cuerpo).onclick = () => {
      Object.assign(filtro, { estados: [], buscar: '', pagina: 1 });
      lista();
    };
    let espera = null;
    $('#buscar-destinatario', cuerpo).oninput = (e) => {
      clearTimeout(espera);
      espera = setTimeout(() => {
        Object.assign(filtro, { buscar: e.target.value.trim(), pagina: 1 });
        destinatarios(lanzamiento);
      }, 300);
    };
    $$('[data-estado-destinatario]', cuerpo).forEach((c) => {
      c.onchange = () => {
        filtro.estados = $$('[data-estado-destinatario]', cuerpo).filter((x) => x.checked)
          .map((x) => x.dataset.estadoDestinatario);
        filtro.pagina = 1;
        destinatarios(lanzamiento);
      };
    });
    $$('[data-pagina-destinatarios]', cuerpo).forEach((b) => {
      b.onclick = () => { filtro.pagina = Number(b.dataset.paginaDestinatarios); destinatarios(lanzamiento); };
    });
    $('[data-csv-destinatarios]', cuerpo)?.addEventListener('click', async () => {
      try {
        const csv = await api.mensajes.csvDestinatarios(encuesta.id, mensaje.id,
          lanzamiento.trabajo_id, { estado: filtro.estados, buscar: filtro.buscar || undefined });
        descargarCsv(csv.nombre, csv.csv);
        toast(`CSV con ${csv.filas} destinatario(s). La exportación quedó registrada.`, 'ok');
      } catch (error) {
        toast(error.message, 'err');
      }
    });
  };
  lista();
  return caja;
}

/* R-SEG.4 (D105) — mandar el mensaje a un número de prueba para ver cómo
   llega. No es una persona: no crea participación ni convocatoria, no
   cuenta en los contadores y el botón lleva un valor fijo de prueba, nunca
   un id_persona. Tiene un tope por mensaje y por día. */
async function abrirPrueba(encuesta, mensaje) {
  const caja = modal({
    titulo: `Enviar prueba · ${mensaje.nombre}`,
    ancho: '640px',
    cuerpo: `
      <div id="prueba-alerta"></div>
      <div class="form-row">
        <div class="form-group"><label>Número de WhatsApp</label>
          <input type="tel" name="celular" id="prueba-celular" placeholder="099 123 456 o +598…" /></div>
        <div class="form-group"><label>Nombre (opcional)</label>
          <input type="text" name="nombre" id="prueba-nombre"
            placeholder="Lo que va en el nombre del panelista" /></div>
      </div>
      <p class="small muted">No es un panelista: no queda en la convocatoria ni en los
        contadores, y el botón lleva <span class="mono">prueba</span> en lugar del
        identificador de una persona.</p>
      <div id="pruebas-recientes">${cargando('8vh')}</div>`,
    acciones: [
      { texto: 'Cerrar', clase: 'btn-outline', onClick: cerrarModal },
      { texto: 'Enviar prueba', clase: 'btn-orange', onClick: async (c) => {
          const celular = $('#prueba-celular', c).value.trim();
          if (!celular) {
            $('#prueba-alerta', c).innerHTML = alerta('Escribí el número al que mandar la prueba.');
            return;
          }
          const enCurso = bloquearModal(c);
          try {
            const salida = await api.mensajes.enviarPrueba(encuesta.id, mensaje.id, celular,
                                                           $('#prueba-nombre', c).value.trim() || undefined);
            enCurso.soltar();
            $('#prueba-alerta', c).innerHTML = (salida.estado === 'fallido'
              ? alerta(`Meta no lo aceptó: ${salida.motivo_etiqueta || salida.error || ''}`)
              : alerta(`Prueba enviada a ${salida.celular}.`, 'success'))
              + (salida.avisos || []).map((a) => alerta(a, 'warn')).join('');
          } catch (error) {
            enCurso.soltar();
            $('#prueba-alerta', c).innerHTML = alerta(error.message);
          }
          await recientes();
        } },
    ],
  });
  const boton = $('.modal-foot .btn-orange', caja);
  const recientes = async () => {
    try {
      const salida = await api.mensajes.pruebas(encuesta.id, mensaje.id);
      boton.disabled = !salida.restantes_hoy;
      $('#pruebas-recientes', caja).innerHTML = `
        <p class="small" data-restantes-hoy="${salida.restantes_hoy}">Quedan
          <strong>${salida.restantes_hoy}</strong> de ${salida.tope_diario} pruebas hoy para este
          mensaje.</p>
        ${salida.items.length ? `<div class="table-wrap"><table id="tabla-pruebas">
          <thead><tr><th>Cuándo</th><th>Número</th><th>Quién</th><th>Estado</th></tr></thead>
          <tbody>${salida.items.map((p) => `<tr>
            <td class="small">${esc(fechaHora(p.enviado_en))}</td>
            <td class="mono small">${esc(p.celular)}</td>
            <td class="small">${esc(p.actor || '—')}</td>
            <td class="small"><span class="badge ${CLASE_DE_SEGUIMIENTO[p.estado === 'aceptado'
              ? 'enviado' : p.estado] || ''}">${esc(p.estado_etiqueta)}</span>${p.motivo_etiqueta
              ? `<div class="texto-peligro">${esc(p.motivo_etiqueta)}</div>` : ''}</td>
          </tr>`).join('')}</tbody></table></div>` : ''}`;
    } catch (error) {
      $('#pruebas-recientes', caja).innerHTML = alerta(error.message);
    }
  };
  await recientes();
  return caja;
}

/* R-CF.6 / R-CF.7 — los mensajes de cada panelista en la convocatoria. */
function celdaDeMensajes(p) {
  const envios = p.mensajes || [];
  if (!envios.length) return '<td class="small muted" data-mensajes-de-persona>—</td>';
  return `<td class="small" data-mensajes-de-persona>${envios.map((e) => {
    const [texto, clase] = ESTADO_DE_ENVIO[e.estado] || [e.estado, ''];
    return `<div title="${esc(`${fechaHora(e.enviado_en)}${e.error ? ` · ${e.error}` : ''}`)}">
      ${esc(e.mensaje)} <span class="badge ${clase}" data-estado-envio="${esc(e.estado)}">${esc(texto)}</span></div>`;
  }).join('')}</td>`;
}

async function verificarCruce(encuestaId) {
  const contenedor = $('#cruce');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('12vh');
  try {
    const cruce = await api.encuestas.cruce(encuestaId);
    contenedor.innerHTML = `
      <div class="resultado">
        <div class="r"><div class="r-num">${cruce.boveda.convocados}</div>
          <div class="r-label">Convocados (bóveda)</div></div>
        <div class="r"><div class="r-num">${cruce.semantica.individuos}</div>
          <div class="r-label">Individuos (semántico)</div></div>
        <div class="r"><div class="r-num">${cruce.semantica.preguntas}</div>
          <div class="r-label">Preguntas</div></div>
        <div class="r"><div class="r-num">${cruce.semantica.respuestas}</div>
          <div class="r-label">Respuestas</div></div>
      </div>
      <div class="alert ${cruce.cruce_ok ? 'alert-success' : 'alert-error'}">
        ${cruce.cruce_ok
          ? 'Los dos stores comparten el mismo ref_estudio y las personas del store semántico salen de lo convocado acá.'
          : 'El store semántico tiene individuos que no fueron convocados en esta encuesta. Revisar.'}
      </div>`;
  } catch (error) {
    contenedor.innerHTML = alerta(
      error.status === 404
        ? 'Esta encuesta todavía no tiene nada del lado semántico: falta ingestar.'
        : error.message,
      error.status === 404 ? 'info' : 'error');
  }
}
