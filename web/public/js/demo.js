/* Backend en memoria para MODO DEMO.

   Se usa solo cuando el proyecto Firebase todavía no está configurado.
   Reproduce las reglas que importan de la Fase 1 —dedup, gate de
   consentimiento, membresías N:M, cascada de baja, puente entre stores por
   `ref_estudio`— para poder recorrer la interfaz de verdad, pero NO es el
   sistema: no persiste nada, no hay Postgres y no hay embeddings.

   El "store semántico" de acá es un objeto aparte a propósito: se ve que solo
   recibe `id_persona` y `ref_estudio`, nunca PII. */

const VERSION = window.VERSION_CONSENTIMIENTO || 'consentimiento-2026-01';

// D106 — los segmentos guardados de las consultas demográficas, por ejecución.
const segmentosDemo = new Map();
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    }));

const ahora = () => new Date().toISOString();

/* Addendum de R3.9 — marcar sin campo: se excluye del store semántico y no
   se guarda. Tiene que coincidir con `sav.SOLO_EXCLUIR` del backend. */
const SOLO_EXCLUIR = '(no guardar)';

/* Un `.sav` guarda `2` y «Femenino» por separado: sin traducir, la ficha se
   llena de códigos y la composición por sexo queda inservible. */
const SEXO_CANONICO = {
  f: 'F', femenino: 'F', femenina: 'F', mujer: 'F', female: 'F',
  m: 'M', masculino: 'M', masculina: 'M', hombre: 'M', varon: 'M',
  'varón': 'M', male: 'M',
  x: 'X', otro: 'X', otra: 'X', 'no binario': 'X', 'no binarie': 'X',
};

function valorDemografico(campo, crudo, opciones) {
  if (crudo === undefined || crudo === null) return null;
  let texto = String(crudo).trim();
  if (!texto) return null;
  const etiqueta = (opciones || {})[texto];
  if (etiqueta) texto = String(etiqueta).trim();
  if (campo === 'sexo') return SEXO_CANONICO[texto.toLowerCase()] || texto;
  return texto;
}
const diasAtras = (n) => new Date(Date.now() - n * 86400000).toISOString();

/* ── Estado ─────────────────────────────────────────────────────── */

const UMBRALES_DEFAULT = {
  max_convocatorias_ventana: 3, ventana_dias: 90,
  max_convocatorias_total: null, dias_minimos_entre: 14,
};

const EXPLICACIONES_MUESTREO = {
  sin_consentimiento: 'no tiene consentimiento vigente de contacto_participacion',
  pendiente_de_consentimiento: 'fue creada por una ingesta sin base legal registrada',
  ya_convocado_a_esta_encuesta: 'ya está convocada a esta encuesta',
  demasiadas_convocatorias_recientes: 'superó el tope de convocatorias de la ventana',
  demasiadas_convocatorias_acumuladas: 'superó el tope de convocatorias acumuladas',
  convocado_hace_muy_poco: 'fue convocada hace menos de los días mínimos entre olas',
  cuota_del_segmento_ya_cubierta: 'su segmento no tiene brecha que cerrar',
};

const bd = {
  // Store de bóveda: PII + paneles.
  personas: [],
  // R-WA (D98) — la bandeja de WhatsApp y sus exportaciones.
  whatsapp: [],
  exportacionesWhatsapp: [],
  avisosWhatsappFallidos: 1,
  alias: [],
  paneles: [],
  membresias: [],
  consentimientos: [],
  encuestas: [],
  participaciones: [],
  revisiones: [],
  // D92 — las corridas de la limpieza de cargas provisorias.
  limpiezas: [],
  borradas: [],
  // Store semántico: SOLO id_persona, ref_estudio y contenido despersonalizado.
  semantica: { cuestionarios: [], individuos: [], preguntas: [], respuestas: [] },
  // Fase 2
  objetivos: [],          // universo de referencia por panel/dimensión
  guardadas: [],          // definiciones de consulta reutilizables
  usuarios: [],           // padrón de personal de Equipos (nunca panelistas)
  auditoriaUsuarios: [],
  reidentificaciones: [],
  // Fase 3
  umbralesFatiga: {},      // por panel; vacío = rigen los defaults
  movimientos: [],         // el ledger de puntos: el saldo es su suma
  premios: [],
  canjes: [],
  bonos: [],
  inscripciones: [],       // solicitudes de la landing, todavía no personas
  /* R5.7.d — desde la Fase 5 no se puede otorgar una finalidad sin una
     versión activa de su texto, así que el demo arranca con las dos
     publicadas. No es maquillaje: en producción publicarlas es precondición
     del alta, y un demo que permitiera enrolar sin texto mostraría un
     sistema que no existe. */
  textosConsentimiento: [
    { id: 1, finalidad: 'contacto_participacion', version: 'consentimiento-2026-01',
      cuerpo: 'Autorizo a Equipos Consultores a contactarme para invitarme a '
            + 'participar en estudios de investigación de mercado.',
      activo: true, creado_por: 'demo@equipos.com.uy',
      creado_en: '2026-01-15T10:00:00Z' },
    { id: 2, finalidad: 'uso_semantico', version: 'consentimiento-2026-01',
      cuerpo: 'Autorizo el análisis del contenido de mis respuestas para '
            + 'estudios posteriores, de forma disociada de mis datos '
            + 'identificatorios.',
      activo: true, creado_por: 'demo@equipos.com.uy',
      creado_en: '2026-01-15T10:00:00Z' },
  ],
  cargas: [],              // R3.13 — lotes incorporados sin panel
  vinculos: [],            // R-ORG.1 — de qué carga proviene cada persona
  registrosDeCanales: [],  // R-CAN — los canales declarados para una carga
  pasosDeAudiencia: [],    // R-AU.2 — cómo se armó la audiencia de cada encuesta
  tematicas: [],           // R-TEM.1 — el vocabulario compartido de temáticas
  cargaTematicas: [],      // R-TEM.1 — qué temáticas cubre cada carga
  clientes: [],            // R-CLI.1 — para quién se hizo cada estudio
  listaNegra: [],          // R-LN — una fila por entrada; activa = sin removido_en
  atributos: [],           // R3.14 — el catálogo de segmentadores
  canales: [],             // R4.4 — preferencias de canal por persona
  series: [],              // R4.1.b — series comparables entre olas
  auditoriaSeries: [],     // R4.1.b — el rastro va en la bóveda, no del lado semántico
  pesosOptimizador: {},    // R4.2 — por panel; vacío = rigen los defaults
  cambiosDeEstado: [],     // D85 · R-CF.1 — quién cambió el estado de una encuesta
  mensajes: [],            // D85 · R-CF.4 — los mensajes de cada encuesta
  envios: [],              // D85 · R-CF.6 — un registro por persona y por envío
  trabajos: [],            // D85 · los envíos «en diferido» de la copia demo
  secuencias: {
    panel: 1, encuesta: 1, revision: 1, consentimiento: 1, semantica: 1,
    guardada: 1, auditoria: 1, reident: 1, carga: 1, atributo: 1,
    serie: 1, tematica: 1, mensaje: 1, trabajo: 1,
  },
};

const siguiente = (clave) => bd.secuencias[clave]++;

/* R4.5 — las plantillas que «tiene» la cuenta de WhatsApp de la copia demo.

   Cada una trae su idioma y su `flow_id` adentro, que es exactamente la razón
   por la que la pantalla los dejó de pedir por separado. `invitacion_ola`
   está en dos idiomas a propósito: son dos plantillas distintas, se aprueban
   por separado, y elegir una por la otra sería mandarle a la gente en el
   idioma equivocado. */
const PLANTILLAS_DEMO = [
  { nombre: 'invitacion_ola', idioma: 'es', estado: 'APPROVED',
    categoria: 'MARKETING', flow_id: '7412880031',
    texto_boton: 'Responder la encuesta',
    cuerpo: 'Hola, somos Equipos Consultores. Te invitamos a responder una '
          + 'encuesta breve. Gracias por ser parte del panel.', calidad: 'GREEN' },
  { nombre: 'invitacion_ola', idioma: 'pt_BR', estado: 'APPROVED',
    categoria: 'MARKETING', flow_id: '7412880031',
    texto_boton: 'Responder a pesquisa',
    cuerpo: 'Olá, somos a Equipos Consultores. Convidamos você a responder '
          + 'uma pesquisa breve.', calidad: 'GREEN' },
  { nombre: 'recordatorio_ola', idioma: 'es', estado: 'APPROVED',
    categoria: 'UTILITY', flow_id: '7412880032',
    texto_boton: 'Completar ahora',
    cuerpo: 'Te habíamos invitado a una encuesta y todavía está abierta. '
          + 'Si querés, podés completarla acá.', calidad: 'GREEN' },
];

/* ── Semilla ────────────────────────────────────────────────────── */

const SEMILLA = [
  ['4.123.456-7', 'Ana Pérez Bentancor', 'F', '1988-04-12', 'Montevideo', 'ana.perez@correo.uy', '099 123 456', ['contacto_participacion', 'uso_semantico']],
  ['3.987.654-2', 'Beatriz Silva', 'F', '1974-11-30', 'Salto', 'b.silva@correo.uy', '099 234 567', ['contacto_participacion']],
  ['5.222.111-9', 'Carlos Méndez', 'M', '1995-07-08', 'Canelones', 'c.mendez@correo.uy', '099 345 678', ['contacto_participacion', 'uso_semantico']],
  ['2.777.333-1', 'Diego Sosa Fernández', 'M', '1962-02-19', 'Maldonado', 'd.sosa@correo.uy', '099 456 789', ['contacto_participacion', 'uso_semantico']],
  ['4.888.222-5', 'Elena Rodríguez', 'F', '1991-09-25', 'Montevideo', 'e.rodriguez@correo.uy', '099 567 890', ['contacto_participacion']],
  ['1.555.999-3', 'Fernando Castro', 'M', '1958-12-03', 'Rivera', 'f.castro@correo.uy', '099 678 901', ['uso_semantico']],
  ['5.111.777-8', 'Gabriela Núñez', 'F', '2001-06-14', 'Montevideo', 'g.nunez@correo.uy', '099 789 012', ['contacto_participacion', 'uso_semantico']],
  ['3.444.666-0', 'Hugo Ramírez', 'M', '1980-03-27', 'Paysandú', 'h.ramirez@correo.uy', '099 890 123', ['contacto_participacion', 'uso_semantico']],
  ['4.999.111-6', 'Irene Píriz', 'F', '1969-08-05', 'Colonia', 'i.piriz@correo.uy', '099 901 234', ['contacto_participacion']],
  ['5.333.888-4', 'Joaquín Lema', 'M', '1998-01-22', 'Tacuarembó', 'j.lema@correo.uy', '099 012 345', ['contacto_participacion', 'uso_semantico']],
];

/* R3.14 — el catálogo. En la copia demo los valores siguen viviendo en la
   ficha de cada persona (`p.sexo`, `p.localidad`), porque lo que el demo
   imita es la **API**, no el esquema; lo que sí hace falta es que el catálogo
   exista y responda, que es de donde las pantallas arman sus desplegables. */
const DEPARTAMENTOS = [
  'Artigas', 'Canelones', 'Cerro Largo', 'Colonia', 'Durazno', 'Flores',
  'Florida', 'Lavalleja', 'Maldonado', 'Montevideo', 'Paysandú', 'Río Negro',
  'Rivera', 'Rocha', 'Salto', 'San José', 'Soriano', 'Tacuarembó',
  'Treinta y Tres',
];
const TRAMOS = ['<18', '18-24', '25-34', '35-44', '45-54', '55-64', '65+'];

function crearAtributo({ clave, etiqueta, tipo = 'categorico', categorias = [],
                         descripcion = null, es_especial = false }) {
  const atributo = {
    id: siguiente('atributo'), clave, etiqueta, tipo, descripcion,
    es_especial, activo: true, orden: bd.atributos.length * 10 + 10,
    creado_en: ahora(), del_nucleo: ['sexo', 'localidad', 'tramo_etario', 'edad']
      .includes(clave),
    tiene_datos: false,
    categorias: categorias.map((c, i) => ({
      id: bd.atributos.length * 100 + i + 1,
      clave: typeof c === 'string' ? c : c.clave,
      etiqueta: typeof c === 'string' ? c : (c.etiqueta || c.clave),
      orden: (i + 1) * 10, activo: true,
    })),
  };
  bd.atributos.push(atributo);
  return atributo;
}

function sembrarCatalogo() {
  crearAtributo({
    clave: 'sexo', etiqueta: 'Sexo',
    descripcion: 'Segmentador de cuota básico.',
    categorias: [{ clave: 'F', etiqueta: 'Femenino' },
                 { clave: 'M', etiqueta: 'Masculino' },
                 { clave: 'X', etiqueta: 'Otro / no binario' }],
  });
  crearAtributo({
    clave: 'tramo_etario', etiqueta: 'Tramo etario', tipo: 'derivado',
    descripcion: 'Se deriva de la fecha de nacimiento; si no hay, de la edad '
      + 'declarada envejecida hasta hoy.',
    categorias: TRAMOS,
  });
  crearAtributo({
    clave: 'edad', etiqueta: 'Edad', tipo: 'derivado',
    descripcion: 'Edad efectiva, derivada de la fecha de nacimiento.',
  });
  crearAtributo({
    clave: 'localidad', etiqueta: 'Localidad',
    descripcion: 'Segmentador geográfico.', categorias: DEPARTAMENTOS,
  });
  // Y uno definido por un admin, para que se vea el caso de uso de R3.14.
  crearAtributo({
    clave: 'nivel_educativo', etiqueta: 'Nivel educativo',
    descripcion: 'Máximo nivel alcanzado, tal como lo releva el campo.',
    categorias: [{ clave: 'primaria', etiqueta: 'Primaria' },
                 { clave: 'secundaria', etiqueta: 'Secundaria' },
                 { clave: 'terciaria', etiqueta: 'Terciaria o más' }],
  });
}

function sembrar() {
  sembrarCatalogo();
  const nacional = crearPanel('Panel Nacional', 'Panel general de hogares, cobertura país.');
  const joven = crearPanel('Panel Joven 18-29', 'Submuestra de jóvenes urbanos.');

  SEMILLA.forEach(([documento, nombre, sexo, fechaNacimiento, localidad, email, celular, finalidades], i) => {
    const idPersona = uuid();
    bd.personas.push({
      id_persona: idPersona, documento, nombre, sexo,
      fecha_nacimiento: fechaNacimiento, localidad, email, celular,
      contacto: null, observaciones: null, creado_en: diasAtras(120 - i * 7),
    });
    bd.alias.push({ id_persona: idPersona, origen: 'dooblo', id_en_origen: `R-${String(i + 1).padStart(3, '0')}` });
    // R4.4 — el celular en E.164, y los canales que aceptó. Los primeros seis
    // aceptaron WhatsApp: alcanza para que el envío tenga a quién mandarle y
    // para que se vea a quién deja afuera.
    bd.personas[bd.personas.length - 1].celular =
      '+598' + String(celular || '').replace(/\D/g, '').replace(/^0/, '');
    ['email', ...(i < 6 ? ['whatsapp'] : [])].forEach((canal) => bd.canales.push({
      id_persona: idPersona, canal, estado: 'activa', activa: true,
      version_texto: 'optin-2026-01', origen: 'alta_manual',
      otorgado_en: diasAtras(120 - i * 7), revocado_en: null,
    }));
    finalidades.forEach((finalidad) => otorgar(idPersona, finalidad, VERSION, diasAtras(120 - i * 7)));
    agregarMiembro(nacional.id, idPersona);
    const edad = new Date().getFullYear() - Number(fechaNacimiento.slice(0, 4));
    if (edad <= 29) agregarMiembro(joven.id, idPersona);
  });

  // Una ola ya fieldeada e ingestada, para que el cruce entre stores se vea.
  const ola = crearEncuesta(nacional.id, 'Ola 1 — Consumo de bebidas', '2026-07-15');
  convocar(ola.id, { todo_el_panel: true });
  ola.estado = 'cerrada';
  const preguntas = [
    { codigo: 'P1', texto: '¿Qué bebida consume habitualmente?', tipo: 'cerrada', opciones: { 1: 'Fernet', 2: 'Whisky', 3: 'Cerveza' }, orden: 1 },
    { codigo: 'P2', texto: '¿Por qué la elige?', tipo: 'abierta', orden: 2 },
  ];
  /* Las respuestas no son al azar: hay una de cada caso que la consulta
     semántica tiene que resolver. La tercera —«no me gusta el fernet, lo
     detesto»— es la de polaridad opuesta, la que sale primero en el recall y
     tiene que quedar afuera del ranking final. */
  const respuestas = [
    ['1', 'Porque me encanta el fernet, lo tomo siempre'],
    ['1', 'Es lo que tomamos en casa desde siempre'],
    ['1', 'No me gusta el fernet, lo detesto, lo tomo por compromiso'],
    ['2', 'Por la calidad del whisky'],
    ['3', 'Es lo que toman mis amigos'],
    ['1', 'Me encanta, es mi bebida favorita'],
    ['2', ''],
    ['3', 'Prefiero algo liviano'],
    ['1', 'Nunca me gustó mucho, pero es lo que hay'],
    ['3', 'Por el precio'],
  ];
  ingestar(ola.id, {
    preguntas,
    filas: bd.participaciones
      .filter((p) => p.encuesta_id === ola.id)
      .map((p, i) => ({
        id_en_origen: bd.alias.find((a) => a.id_persona === p.id_persona).id_en_origen,
        P1: respuestas[i % respuestas.length][0],
        P2: respuestas[i % respuestas.length][1],
      })),
  });

  /* R4.1 — una segunda ola de la **misma** gente que vuelve a preguntar lo
     mismo, con otra redacción y otras opciones. Es lo que hace demostrable
     todo el bloque longitudinal: sin dos olas comparables, una serie no tiene
     qué comparar y la matriz de transiciones no tiene qué mostrar.

     La redacción distinta no es un detalle de color: es exactamente el
     problema que R4.1.b resuelve. Si las dos olas preguntaran con las mismas
     palabras y las mismas opciones, declarar una serie no haría falta. */
  const olaSeguimiento = crearEncuesta(
    nacional.id, 'Ola 4 — Consumo de bebidas (seguimiento)', '2027-02-20');
  convocar(olaSeguimiento.id, { todo_el_panel: true });
  olaSeguimiento.estado = 'cerrada';
  const respuestasSeguimiento = [
    ['A', 'Sigo con el fernet, no lo cambio'],
    ['C', 'Me pasé a la cerveza este verano'],
    ['C', 'Dejé el fernet, me caía mal'],
    ['B', 'El whisky sigue siendo lo mío'],
    ['C', 'Cerveza, como siempre'],
    ['A', 'Fernet toda la vida'],
    ['B', 'Whisky los fines de semana'],
    ['A', 'Me pasé al fernet, me lo hicieron probar'],
    ['C', 'Ahora tomo cerveza'],
    ['C', 'Cerveza, por el precio'],
  ];
  ingestar(olaSeguimiento.id, {
    preguntas: [
      { codigo: 'B1', texto: '¿Cuál es hoy su bebida de consumo habitual?',
        tipo: 'cerrada',
        opciones: { A: 'Fernet con cola', B: 'Whisky', C: 'Cerveza' }, orden: 1 },
      { codigo: 'B2', texto: '¿Cambió algo respecto del año pasado?',
        tipo: 'abierta', orden: 2 },
    ],
    filas: bd.participaciones
      .filter((p) => p.encuesta_id === olaSeguimiento.id)
      .map((p, i) => ({
        id_en_origen: bd.alias.find((a) => a.id_persona === p.id_persona).id_en_origen,
        B1: respuestasSeguimiento[i % respuestasSeguimiento.length][0],
        B2: respuestasSeguimiento[i % respuestasSeguimiento.length][1],
      })),
  });

  // Una ola en campo, para poder convocar desde la interfaz.
  crearEncuesta(joven.id, 'Ola 2 — Hábitos digitales', '2026-09-20');

  // Y una sin convocar en el panel que sí tiene universo de referencia: es
  // la que deja ver el muestreo de la Fase 3 haciendo lo suyo, priorizando
  // la brecha contra un objetivo cargado. Su mensaje es un WhatsApp Flow
  // (D87): el Flow es un botón de la plantilla, no una sección aparte (lo
  // siembra `sembrarConvocatoriaDemo`).
  crearEncuesta(nacional.id, 'Ola 3 — Movilidad urbana', '2026-10-10');

  // R3.13 — una carga externa ya hecha: gente incorporada con sus respuestas
  // que **no** es panelista. Sin esto el filtro «sin panel» de la pantalla de
  // panelistas no tendría nada que mostrar, que es justamente el caso que el
  // requisito existe para resolver.
  const omnibus = {
    id: siguiente('carga'), nombre: 'Ómnibus agosto 2026',
    descripcion: 'Estudio de terceros. Esta gente no es panelista.',
    // R-ORG.4 — los datos del estudio viven en la carga.
    fecha_estudio: '2026-08-15', publico_objetivo: 'Población adulta de todo el país',
    // boveda/0026 — tipo de datos y modo de relevamiento, también en la carga.
    tipo_datos_origen: 'encuesta', tipo_datos_origen_otro: null,
    modo_relevamiento: 'telefonico', modo_relevamiento_otro: null,
    ref_estudio: uuid(), creado_en: diasAtras(25), creado_por: 'demo',
  };
  // R-EU.1 — y su encuesta: independiente, cerrada, con los datos del estudio.
  const estudioOmnibus = crearEncuesta(null, omnibus.nombre, omnibus.fecha_estudio, {
    estado: 'cerrada', publico_objetivo: omnibus.publico_objetivo,
    descripcion: omnibus.descripcion, ref_estudio: omnibus.ref_estudio,
  });
  omnibus.encuesta_id = estudioOmnibus.id;
  bd.cargas.push(omnibus);
  const EXTERNOS = [
    ['1.234.567-8', 'Karina Bentancur', 'F', '1983-05-11', 'Durazno', 'k.bentancur@correo.uy', '1', 'La compro por costumbre, siempre la misma'],
    ['2.345.678-9', 'Leonardo Ferreira', 'M', '1977-10-02', 'Montevideo', 'l.ferreira@correo.uy', '3', 'Me la recomendó un amigo y me quedé con esa'],
    ['3.456.789-0', 'Mariana Olivera', 'F', '1996-03-19', 'Florida', 'm.olivera@correo.uy', '2', 'Es la que consigo cerca de casa'],
  ];
  EXTERNOS.forEach(([documento, nombre, sexo, fechaNacimiento, localidad, email], i) => {
    const idPersona = uuid();
    bd.personas.push({
      id_persona: idPersona, documento, nombre, sexo,
      fecha_nacimiento: fechaNacimiento, localidad, email, celular: null,
      contacto: null, observaciones: null, creado_en: diasAtras(25),
    });
    // La finalidad obligatoria de una carga es el uso semántico; el contacto
    // no se pide y por eso no lo tienen: son consultables y no convocables.
    otorgar(idPersona, 'uso_semantico', VERSION, diasAtras(25));
    // R-ORG.1 — la carga los creó.
    vincular(idPersona, omnibus.id, 'creada');
  });
  // Y una panelista que ya existía y el dedup encontró en el ómnibus: así la
  // ficha muestra los dos orígenes, «creada» y «reutilizada».
  vincular(bd.personas[0].id_persona, omnibus.id, 'reutilizada');
  ingestarCarga(omnibus.id, {
    columna_id: 'documento',
    tipo_identificador: 'documento',
    preguntas: [
      { codigo: 'Q1', texto: '¿Qué marca compra habitualmente?', tipo: 'cerrada', opciones: { 1: 'La de siempre', 2: 'La más barata', 3: 'La que le recomiendan' }, orden: 1 },
      { codigo: 'Q2', texto: '¿Por qué elige esa marca?', tipo: 'abierta', orden: 2 },
    ],
    filas: EXTERNOS.map(([documento, , , , , , q1, q2]) => ({ documento, Q1: q1, Q2: q2 })),
  });
  // R-TEM — el ómnibus con sus temáticas, una propuesta y otra a mano. Sin
  // esto la sección Cargas no tendría etiquetas que mostrar ni filtrar.
  guardarTematicasDemo(omnibus.id, [
    { nombre: 'elección de marca', origen: 'propuesta_ia', preguntas: ['Q1', 'Q2'] },
    { nombre: 'hábitos de compra', origen: 'propuesta_ia', preguntas: ['Q1'] },
    { nombre: 'recomendaciones de conocidos', origen: 'manual', preguntas: ['Q2'] },
  ]);

  // La calidad de la ola ya fieldeada: la mayoría bien, un par marcados. Sin
  // esto la liquidación de puntos no tendría nada que mostrar, y la revisión
  // de una marca tampoco.
  bd.participaciones
    .filter((p) => p.encuesta_id === ola.id && p.respondio)
    .forEach((p, i) => {
      p.calidad_estado = i % 7 === 3 ? 'sospechoso' : 'ok';
      p.motivo_calidad = i % 7 === 3 ? 'speeder' : null;
      p.duracion_segundos = i % 7 === 3 ? 41 : 300 + i * 17;
    });

  // Un universo de referencia cargado en un panel y no en el otro: así se ve
  // la diferencia entre «no hay brecha» y «no se puede calcular la brecha».
  [['F', 0.52], ['M', 0.48]].forEach(([categoria, proporcion]) => {
    bd.objetivos.push({ panel_id: nacional.id, dimension: 'sexo', categoria, proporcion_objetivo: proporcion });
  });

  // Padrón de la app. Personal de Equipos; acá no va ningún panelista.
  [
    ['Modo demo', 'demo@equipos.com.uy', 'admin'],
    ['Ana Operaciones', 'ana.ops@equipos.com.uy', 'operaciones'],
    ['Bruno Analista', 'bruno@equipos.com.uy', 'analista'],
    ['Clara DPO', 'clara.dpo@equipos.com.uy', 'dpo'],
  ].forEach(([nombre, email, rol], i) => {
    bd.usuarios.push({
      uid: i === 0 ? 'demo' : `uid-demo-${i}`, nombre, email, rol, activo: true,
    });
  });

  // Un alta ambigua esperando decisión humana (caso 3 del dedup).
  const homonimo = bd.personas[3];
  bd.revisiones.push({
    id: siguiente('revision'),
    motivo: 'nombre_fecha_nacimiento',
    estado: 'pendiente',
    creado_en: diasAtras(2),
    datos: {
      persona: {
        nombre: homonimo.nombre, fecha_nacimiento: homonimo.fecha_nacimiento,
        sexo: 'M', localidad: 'Rocha',
      },
      consentimientos: [{ finalidad: 'contacto_participacion', version_texto: VERSION }],
      panel_id: nacional.id,
    },
    candidatos: [{ id_persona: homonimo.id_persona, nombre: homonimo.nombre, localidad: homonimo.localidad }],
  });

  /* ── Fase 3 ─────────────────────────────────────────────────────
     Lo justo para que las pantallas nuevas tengan de qué hablar: un
     catálogo con un premio agotado (para que se vea el estado), saldo
     para que un canje sea posible, un bono vigente y otro vencido, un
     texto de consentimiento publicado —sin él la landing no recibe— y
     dos inscripciones esperando, una de ellas de alguien que ya está
     en el panel. */

  bd.premios.push(
    { id: 1, nombre: 'Orden de compra $1.000', descripcion: 'Canjeable en comercios adheridos.',
      costo_puntos: 500, stock: null, activo: true },
    { id: 2, nombre: 'Auriculares inalámbricos', descripcion: 'Stock limitado.',
      costo_puntos: 1200, stock: 3, activo: true },
    { id: 3, nombre: 'Entradas de cine (par)', descripcion: 'Válidas de lunes a jueves.',
      costo_puntos: 300, stock: 0, activo: true },
  );

  bd.personas.slice(0, 6).forEach((persona, i) => {
    bd.movimientos.push({
      id: bd.movimientos.length + 1, id_persona: persona.id_persona, tipo: 'earn',
      puntos: 100 + i * 50, encuesta_id: bd.encuestas[0]?.id ?? null,
      motivo: `participación de calidad · ${bd.encuestas[0]?.nombre ?? 'Ola 1'}`,
      creado_en: diasAtras(20 - i),
    });
  });

  bd.canjes.push({
    id: 1, id_persona: bd.personas[0].id_persona, premio_id: 3, costo_puntos: 300,
    estado: 'solicitado', creado_en: diasAtras(3),
  });
  bd.movimientos.push({
    id: bd.movimientos.length + 1, id_persona: bd.personas[0].id_persona,
    tipo: 'canje', puntos: -300, motivo: 'canje · Entradas de cine (par)',
    creado_en: diasAtras(3),
  });

  bd.bonos.push(
    { id: 1, panel_id: nacional.id, dimension: 'sexo', categoria: 'M', puntos_extra: 50,
      desde: diasAtras(10), hasta: null },
    { id: 2, panel_id: nacional.id, dimension: 'localidad', categoria: 'Salto',
      puntos_extra: 80, desde: diasAtras(60), hasta: diasAtras(5) },
  );

  bd.textosConsentimiento.push({
    id: 1, finalidad: 'contacto_participacion', version: VERSION,
    cuerpo: 'Texto de ejemplo del modo demo. El consentimiento real lo redacta y '
          + 'revisa el DPO antes de publicar la landing.',
    activo: true, creado_por: 'demo', creado_en: diasAtras(30),
  });

  const yaEsPanelista = bd.personas[1];
  bd.inscripciones.push(
    { id: 1, nombre: 'Lucía Fernández', email: 'lucia.fernandez@ejemplo.uy',
      celular: '099 123 456', documento: '4.567.890-1', fecha_nacimiento: '1994-07-12',
      sexo: 'F', localidad: 'Montevideo', finalidades: ['contacto_participacion'],
      version_texto: VERSION, acepto_en: diasAtras(1), resolucion: 'crea',
      id_persona_previa: null, estado: 'pendiente', id_persona: null, panel_id: null,
      resuelto_por: null, resuelto_en: null, motivo_rechazo: null, origen: 'landing',
      creado_en: diasAtras(1) },
    { id: 2, nombre: yaEsPanelista.nombre, email: yaEsPanelista.email,
      celular: yaEsPanelista.celular, documento: yaEsPanelista.documento,
      fecha_nacimiento: yaEsPanelista.fecha_nacimiento, sexo: yaEsPanelista.sexo,
      localidad: yaEsPanelista.localidad, finalidades: ['contacto_participacion'],
      version_texto: VERSION, acepto_en: diasAtras(2), resolucion: 'reutiliza',
      id_persona_previa: yaEsPanelista.id_persona, estado: 'pendiente', id_persona: null,
      panel_id: null, resuelto_por: null, resuelto_en: null, motivo_rechazo: null,
      origen: 'landing', creado_en: diasAtras(2) },
  );
  sembrarConvocatoriaDemo();
}

/* ── Operaciones del store de bóveda ────────────────────────────────── */

function crearPanel(nombre, descripcion) {
  const panel = {
    id: siguiente('panel'), nombre, descripcion,
    estado: 'activo', creado_en: ahora(),
  };
  bd.paneles.push(panel);
  return panel;
}

function otorgar(idPersona, finalidad, versionTexto, cuando) {
  const fila = {
    id: siguiente('consentimiento'), id_persona: idPersona, finalidad,
    panel_id: null, estado: 'vigente', version_texto: versionTexto,
    otorgado_en: cuando || ahora(), retirado_en: null,
  };
  bd.consentimientos.push(fila);
  return fila;
}

const vigente = (idPersona, finalidad) => bd.consentimientos.some(
  (c) => c.id_persona === idPersona && c.finalidad === finalidad && c.estado === 'vigente');

function agregarMiembro(panelId, idPersona) {
  const existente = bd.membresias.find((m) => m.panel_id === panelId && m.id_persona === idPersona);
  if (existente) {
    existente.estado = 'activo';
    existente.fecha_baja = null;
    return existente;
  }
  const fila = {
    panel_id: panelId, id_persona: idPersona, estado: 'activo',
    fecha_alta: ahora(), fecha_baja: null,
  };
  bd.membresias.push(fila);
  return fila;
}

/* El doble de `personas.CAMPOS_INVALIDOS_SQL`: qué datos de la persona no
   tienen ninguna letra ni dígito (el nombre, ninguna letra). */
const conContenido = (v) => /[0-9A-Za-zÀ-ÖØ-öø-ÿ]/.test(v);
const conLetras = (v) => /[A-Za-zÀ-ÖØ-öø-ÿ]/.test(v);
function camposInvalidosDemo(idPersona) {
  const p = bd.personas.find((x) => x.id_persona === idPersona) || {};
  const mal = (v, prueba = conContenido) => v != null && v !== '' && !prueba(String(v));
  return [
    mal(p.nombre, conLetras) ? 'nombre' : null,
    mal(p.documento) ? 'documento' : null,
    mal(p.email) ? 'email' : null,
    mal(p.celular) ? 'celular' : null,
    bd.alias.some((a) => a.id_persona === idPersona && mal(a.id_en_origen)) ? 'id_en_origen' : null,
  ].filter(Boolean);
}

function crearEncuesta(panelId, nombre, fechaCampo, extra = {}) {
  // R-EU.2 — la encuesta es el estudio: sus datos viven acá, no en la carga.
  const fila = {
    id: siguiente('encuesta'), panel_id: panelId || null, nombre,
    tipo: panelId ? 'panel' : 'independiente',
    // boveda/0033 — de dónde viene: una independiente sin decirlo es de una
    // carga (el desde-consulta lo declara).
    origen: panelId ? 'panel' : 'carga',
    fecha_campo: fechaCampo || null, estado: 'borrador',
    publico_objetivo: null, descripcion: null, clientes: [],
    ref_estudio: uuid(), creado_en: ahora(), ...extra,
  };
  bd.encuestas.push(fila);
  return fila;
}

/* R-EU.1 — la carga de una encuesta que se ingestó antes de que existieran
   las cargas (las olas sembradas): una sola, con el mismo `ref_estudio`. */
function cargaDeEncuesta(encuesta) {
  let carga = bd.cargas.find((c) => c.encuesta_id === encuesta.id);
  if (!carga) {
    carga = {
      id: siguiente('carga'), nombre: encuesta.nombre, descripcion: null,
      encuesta_id: encuesta.id, ref_estudio: encuesta.ref_estudio,
      tipo_datos_origen: 'encuesta', tipo_datos_origen_otro: null,
      modo_relevamiento: 'web', modo_relevamiento_otro: null,
      creado_en: ahora(), creado_por: 'demo',
    };
    bd.cargas.push(carga);
  }
  return carga;
}

const clientesDeIds = (ids = []) => ids.map((id) => bd.clientes.find((c) => c.id === id))
  .filter(Boolean).sort((a, b) => a.nombre.localeCompare(b.nombre));

/* R-EU.2 — las temáticas son del estudio. La demo las guarda por carga (como
   antes) y la encuesta muestra la unión de las de sus cargas. */
function tematicasDeEncuesta(encuestaId) {
  const vistas = new Map();
  bd.cargas.filter((c) => c.encuesta_id === encuestaId)
    .forEach((c) => tematicasDe(c.id).forEach((t) => { if (!vistas.has(t.id)) vistas.set(t.id, t); }));
  return [...vistas.values()].sort((a, b) => a.nombre.localeCompare(b.nombre));
}

function conteosDeEncuesta(encuestaId) {
  const suyas = bd.participaciones.filter((p) => p.encuesta_id === encuestaId);
  return {
    convocados: suyas.filter((p) => p.convocado !== false).length,
    respondieron: suyas.filter((p) => p.respondio).length,
    no_convocados: suyas.filter((p) => p.respondio && p.convocado === false).length,
  };
}

/* R-ALC (D97) y D99 — encuestas de Alchemer de mentira: una guarda el
   parámetro del panelista y la otra no; la 9105516 tiene los siete enlaces
   activos (y uno cerrado) de la cuenta real; y el resto llena el catálogo. */
const ALCHEMER_DEMO = [
  { id: '9105516', titulo: 'AVANTI 2026 - S00726 - Evaluación de lanzamientos',
    estado: 'Launched', modificada: '2026-11-24', captura: true,
    enlaces: [
      ['26582567', 'Default Link', 'Active',
       'https://survey.alchemer.com/s3/9105516/AVANTI-2026-S00726-Evaluaci-n-de-lanzamientos'],
      ['26582601', 'Panel', 'Active', 'https://encuestas.equipos.com.uy/s3/9105516/avanti-panel'],
      ['26582602', 'WhatsApp', 'Active', 'https://encuestas.equipos.com.uy/s3/9105516/avanti-wa'],
      ['26582603', 'Redes', 'Active', 'https://survey.alchemer.com/s3/9105516/avanti-redes?origen=ig'],
      ['26582604', 'Correo masivo', 'Active', 'https://survey.alchemer.com/s3/9105516/avanti-mail'],
      ['26582605', 'Telefónico', 'Active', 'https://encuestas.equipos.com.uy/s3/9105516/avanti-cati'],
      ['26582606', 'Piloto', 'Active', 'https://survey.alchemer.com/s3/9105516/avanti-piloto'],
      ['26582607', 'Prueba interna', 'Closed', 'https://survey.alchemer.com/s3/9105516/avanti-prueba'],
    ].map(([id, nombre, estado, url]) => ({ id, nombre, estado, url })),
    preguntas: [{ id: 2, codigo: 'P1', texto: '¿Conocía el lanzamiento?', tipo: 'cerrada',
      opciones: { 1: 'Sí', 2: 'No' } }] },
  { id: '7001234', titulo: 'Ola 4 — Consumo de bebidas', estado: 'Launched', modificada: '2026-11-15',
    captura: true, enlaces: [{ id: '1', nombre: 'Enlace principal', estado: 'Active',
      url: 'https://survey.alchemer.com/s3/7001234/ola-4' }],
    preguntas: [
      { id: 2, codigo: 'P1', texto: '¿Qué bebida consume habitualmente?', tipo: 'cerrada',
        opciones: { 1: 'Fernet', 2: 'Whisky', 3: 'Cerveza' } },
      { id: 3, codigo: 'P2', texto: '¿Por qué elige esa marca?', tipo: 'abierta', opciones: {} },
    ] },
  { id: '7005678', titulo: 'Tracking telefonía móvil', estado: 'Launched', modificada: '2026-11-10',
    captura: false, enlaces: [
      { id: '1', nombre: 'Web', estado: 'Active',
        url: 'https://survey.alchemer.com/s3/7005678/telefonia' },
      { id: '2', nombre: 'WhatsApp', estado: 'Active',
        url: 'https://survey.alchemer.com/s3/7005678/telefonia-wa' }],
    preguntas: [{ id: 4, codigo: 'T1', texto: '¿Qué compañía de celular usa?', tipo: 'cerrada',
      opciones: { 1: 'Antel', 2: 'Movistar', 3: 'Claro' } }] },
];
const avisoAlchemerDemo = (captura) => (captura ? null
  : 'Esta encuesta no guarda el parámetro `pid`: las respuestas no van a traer el id_persona.');

/* D99 — el catálogo local: las de arriba y otras 40 que solo sirven para
   buscar (cerradas una de cada tres), ya sincronizado hace dos horas. */
const CATALOGO_ALCHEMER_DEMO = [
  ...ALCHEMER_DEMO.map(({ id, titulo, estado, modificada }) => ({ id, titulo, estado, modificada })),
  ...Array.from({ length: 40 }, (_, i) => ({
    id: String(6000100 + i), titulo: `Tracking mensual ${String(i + 1).padStart(2, '0')}`,
    estado: i % 3 === 0 ? 'Closed' : 'Launched',
    modificada: new Date(Date.UTC(2026, 0, 1 + i * 7)).toISOString().slice(0, 10) })),
];
/* Para las pruebas de pantalla: `alchemerLento` deja sin respuesta los
   pedidos que llaman a Alchemer, como un corte de 60 s. */
export const ajustesDemo = { alchemerLento: false, audienciaDiferidaDesde: 2000,
  // D101 — el id de un mensaje cuyo envío quedó trabado (como el trabajo 40).
  envioTrabadoDe: null,
  // D106 — milisegundos que tarda la composición del resultado (0: lo de siempre).
  composicionLentaMs: 0 };

function trabajoTrabadoDemo(mensaje) {
  let t = bd.trabajos.find((x) => x.destino.tipo === 'mensaje' && x.destino.id === mensaje.id
    && !x.terminal);
  if (!t) {
    t = { trabajo_id: 9000 + mensaje.id, destino: { tipo: 'mensaje', id: mensaje.id },
          estado: 'procesando', estado_etiqueta: 'Procesando', terminal: false,
          lotes_total: 8, lotes_ok: 5, lotes_fallidos: 0, lotes_en_curso: 0,
          lotes_pendientes: 3, lotes_cancelados: 0, filas_total: 390, filas_procesadas: 250,
          porcentaje: 62, operacion: 'envio', resumen: null, fallidos: [],
          trabado: true, minutos_sin_progreso: 52, sin_progreso_desde: diasAtras(52 / 1440),
          acciones_trabado: ['reanudar', 'cerrar'], intervenciones: [],
          creado_en: diasAtras(60 / 1440) };
    bd.trabajos.push(t);
  }
  return t;
}
// D100 · R-AUD.3 — los agregados grandes de la demo: avanzan de estado con
// cada consulta, como la tarea de verdad.
const trabajosDeAudienciaDemo = [];
const sincronizacionDemo = {
  ultima: { id: 1, modo: 'completa', estado: 'terminada', paginas_total: 22,
            paginas_procesadas: 22, avance: 1, terminada_en: diasAtras(2 / 24),
            iniciada_en: diasAtras(2 / 24), estancada: false },
};
function estadoSincronizacionDemo() {
  const u = sincronizacionDemo.ultima;
  if (u.estado === 'en_curso') {
    u.paginas_procesadas = Math.min(u.paginas_total, u.paginas_procesadas + 11);
    u.avance = u.paginas_procesadas / u.paginas_total;
    if (u.paginas_procesadas >= u.paginas_total) {
      Object.assign(u, { estado: 'terminada', terminada_en: ahora() });
    }
  }
  return { ultima: { ...u }, ultima_terminada: u.estado === 'terminada' ? { ...u } : null,
           en_catalogo: CATALOGO_ALCHEMER_DEMO.length };
}
function idAlchemerDemo(texto) {
  const t = String(texto || '').trim();
  const m = /^(\d{4,})$/.exec(t) || /\/s\d*\/(\d{4,})/.exec(t) || /\/id\/(\d{4,})/.exec(t)
    || /[?&]id=(\d{4,})/.exec(t);
  if (!m) {
    throw new ErrorDemo('No se reconoce una encuesta de Alchemer en lo que se pegó. Pegá el id '
      + '(por ejemplo 9105516), la URL del enlace (…/s3/9105516/…) o la de edición.', 400);
  }
  return m[1];
}
const conParametroDemo = (url) => `${url}${url.includes('?') ? '&' : '?'}pid=`;
const enlacesDemo = (a) => a.enlaces.map((e) => ({
  ...e, activo: e.estado !== 'Closed', seguro: true, url_con_parametro: conParametroDemo(e.url) }))
  .sort((x, y) => (x.activo === y.activo ? 0 : x.activo ? -1 : 1));
const sinRespuesta = () => new Promise(() => {});

function vincularAlchemerDemo(encuesta, alchemerId, enlaceId) {
  const a = ALCHEMER_DEMO.find((x) => x.id === idAlchemerDemo(alchemerId));
  if (!a) throw new ErrorDemo('No existe esa encuesta en Alchemer.', 404);
  if (encuesta.alchemer_id !== a.id) encuesta.alchemer_enlace_id = null;
  if (enlaceId) encuesta.alchemer_enlace_id = String(enlaceId);
  encuesta.alchemer_id = a.id;
  encuesta.alchemer = {
    encuesta_id: encuesta.id, alchemer_id: a.id, titulo: a.titulo, preguntas: a.preguntas,
    parametro: 'pid', captura_parametro: a.captura, verificado_en: ahora(),
    actualizado_en: ahora(), aviso: avisoAlchemerDemo(a.captura),
  };
  return { vinculada: true, cuestionario: encuesta.alchemer, aviso: encuesta.alchemer.aviso };
}

function encuestaCompleta(encuesta) {
  const panel = bd.paneles.find((p) => p.id === encuesta.panel_id);
  return {
    alchemer_id: null, alchemer: null,
    ...encuesta, tipo: encuesta.tipo || 'panel',
    panel: panel?.nombre ?? null, panel_estado: panel?.estado ?? null,
    clientes: clientesDeIds(encuesta.clientes),
    tematicas: tematicasDeEncuesta(encuesta.id),
    cargas: bd.cargas.filter((c) => c.encuesta_id === encuesta.id).map(resumenCarga),
    ...conteosDeEncuesta(encuesta.id),
    con_convocatoria: conteosDeEncuesta(encuesta.id).convocados > 0,
  };
}

/* R-EU.1 — quien vino en una carga respondió esa encuesta. Si no estaba
   convocado, queda como «no convocado» (R-EU.4). */
function registrarParticipacionDemo(encuestaId, idPersona) {
  const existente = bd.participaciones.find(
    (p) => p.encuesta_id === encuestaId && p.id_persona === idPersona);
  if (existente) {
    existente.respondio = true;
    existente.respondio_en = existente.respondio_en || ahora();
    return;
  }
  bd.participaciones.push({
    encuesta_id: encuestaId, id_persona: idPersona, origen: 'importacion',
    convocado: false, convocado_en: null, respondio: true, respondio_en: ahora(),
    calidad_estado: 'pendiente',
  });
}

/* R-LN — la lista negra, en chico. Las categorías son las del servidor
   (`lista_negra.CATEGORIAS`): acá están solo porque la demo no tiene uno. */
const CATEGORIAS_LISTA_NEGRA = {
  calidad_respuestas: 'Calidad de respuestas', fraude_duplicacion: 'Fraude o duplicación',
  comportamiento: 'Comportamiento', otro: 'Otro',
};
const entradaDemo = (e) => e && ({
  ...e, categoria_etiqueta: CATEGORIAS_LISTA_NEGRA[e.categoria], activa: !e.removido_en,
});
const listaNegraDe = (idPersona) => entradaDemo(
  bd.listaNegra.find((e) => e.id_persona === idPersona && !e.removido_en)) || null;

function convocar(encuestaId, cuerpo) {
  const encuesta = bd.encuestas.find((e) => e.id === encuestaId);
  let ids = cuerpo.ids_persona || [];
  const panel = bd.paneles.find((p) => p.id === encuesta.panel_id);
  if (panel?.estado === 'archivado') {
    throw new ErrorDemo('El panel está archivado: no recibe encuestas ni convocatorias.', 409);
  }
  if (cuerpo.todo_el_panel) {
    ids = bd.membresias
      .filter((m) => m.panel_id === encuesta.panel_id && m.estado === 'activo')
      .map((m) => m.id_persona);
  }
  // R-LN.2 — afuera, y contados aparte.
  const enListaNegra = ids.filter((id) => listaNegraDe(id));
  ids = ids.filter((id) => !listaNegraDe(id));
  const habilitadas = ids.filter((id) => vigente(id, 'contacto_participacion'));
  const bloqueadas = ids.filter((id) => !vigente(id, 'contacto_participacion'));
  let nuevas = 0;
  habilitadas.forEach((idPersona) => {
    const ya = bd.participaciones.find(
      (p) => p.encuesta_id === encuestaId && p.id_persona === idPersona);
    if (ya) { ya.convocado = true; return; }
    bd.participaciones.push({
      encuesta_id: encuestaId, id_persona: idPersona, origen: 'convocatoria',
      convocado: true, convocado_en: ahora(), respondio: false, respondio_en: null,
      calidad_estado: 'pendiente',
    });
    nuevas++;
  });
  if (encuesta.estado === 'borrador' && habilitadas.length) encuesta.estado = 'en_campo';
  return {
    encuesta_id: encuestaId, convocados_nuevos: nuevas,
    convocados_total: habilitadas.length, sin_consentimiento: bloqueadas,
    en_lista_negra: enListaNegra.length,
  };
}

/* ── Ingesta: lo único que cruza al "store semántico" es el id_persona ── */

function ingestar(encuestaId, cuerpo) {
  const encuesta = bd.encuestas.find((e) => e.id === encuestaId);
  if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
  // R-EU.1 — toda ingesta es una carga de una encuesta.
  return ingestarCarga(cargaDeEncuesta(encuesta).id, cuerpo);
}

/* R3.13 — la misma ingesta, contra una carga en vez de una encuesta. Del
   lado semántico no cambia nada: una carga tiene su `ref_estudio` igual que
   una encuesta. Lo que cambia es que no hay panel al que incorporar ni ola
   que participar. */
function ingestarCarga(cargaId, cuerpo) {
  const carga = bd.cargas.find((c) => c.id === cargaId);
  if (!carga) throw new ErrorDemo('No existe la carga.', 404);
  const encuesta = bd.encuestas.find((e) => e.id === carga.encuesta_id) || null;
  const dePanel = encuesta?.tipo === 'panel';
  // Una encuesta de panel incorpora al panel y registra la participación;
  // una independiente, solo la participación (R-EU.1).
  const resultado = ingestarEn(dePanel ? encuesta : carga, cuerpo, { sinPanel: !dePanel });
  // R-ORG.1 — todos los que la carga resolvió participaron de ella. Si ya
  // estaban vinculados (la carga los creó) el vínculo no se pisa.
  (resultado.resueltos || []).forEach((id) => vincular(id, cargaId, 'reutilizada'));
  if (encuesta && !dePanel) {
    (resultado.resueltos || []).forEach((id) => registrarParticipacionDemo(encuesta.id, id));
  }
  delete resultado.resueltos;
  resultado.carga_id = cargaId;
  resultado.sin_panel = !dePanel;
  resultado.encuesta_id = encuesta?.id ?? null;
  return resultado;
}

/* R-ORG.1 — el vínculo persona ↔ carga. Se fija la primera vez y no se pisa.
   D94 · R-INC.1 — quien ya estaba en una carga anterior de la misma
   encuesta queda `repetida` (lo mismo que `cargas.registrar_vinculos`). */
function vincular(idPersona, cargaId, origen) {
  if (bd.vinculos.some((v) => v.id_persona === idPersona && v.carga_id === cargaId)) return;
  const carga = bd.cargas.find((c) => c.id === cargaId);
  const anterior = carga && bd.vinculos.some((v) => v.id_persona === idPersona && bd.cargas.some(
    (c) => c.id === v.carga_id && c.encuesta_id === carga.encuesta_id && c.id < carga.id));
  bd.vinculos.push({ id_persona: idPersona, carga_id: cargaId,
                     origen: anterior ? 'repetida' : origen, creado_en: ahora() });
}

/* D94 · R-INC.5 — lo mismo que `cargas.resumen_de_personas`. */
function resumenDePersonasDemo(suyos) {
  const n = (origen) => suyos.filter((v) => v.origen === origen).length;
  const partes = [`${suyos.length} en el archivo`, `${n('creada')} nuevos`,
                  `${n('reutilizada')} reutilizados de otros estudios`];
  if (n('repetida')) partes.push(`${n('repetida')} ya estaban en cargas anteriores de esta encuesta`);
  return partes.join(' · ');
}

/* D92 · R-CAN-C.3 — lo mismo que `cargas.limpiar_provisorias`. */
function limpiarProvisoriasDemo(disparadaPor) {
  const viejas = bd.cargas.filter((c) => c.provisoria
    && Date.now() - new Date(c.creado_en).getTime() > 864e5);
  bd.cargas = bd.cargas.filter((c) => !viejas.includes(c));
  const encuestas = bd.encuestas.filter((e) => e.provisoria
    && !bd.cargas.some((c) => c.encuesta_id === e.id));
  bd.encuestas = bd.encuestas.filter((e) => !encuestas.includes(e));
  const fila = { id: bd.limpiezas.length + 1, ejecutada_en: ahora(), disparada_por: disparadaPor,
                 actor: disparadaPor === 'manual' ? 'demo' : null,
                 cargas_eliminadas: viejas.length, encuestas_eliminadas: encuestas.length };
  bd.limpiezas.push(fila);
  return { ...fila, horas: 24 };
}

/* boveda/0026 — el mismo vocabulario que `cargas.TIPOS_DATOS_ORIGEN` y
   `cargas.MODOS_RELEVAMIENTO`. Es el doble del servidor, y la pantalla lo
   recibe de `GET /cargas` igual que de allá. */
const OPCIONES_CARGA = {
  tipo_datos_origen: [
    { clave: 'encuesta', etiqueta: 'Encuesta' },
    { clave: 'reclutamiento', etiqueta: 'Reclutamiento' },
    { clave: 'otro', etiqueta: 'Otro' },
  ],
  modo_relevamiento: [
    { clave: 'cara_a_cara', etiqueta: 'Cara a cara' },
    { clave: 'telefonico', etiqueta: 'Telefónico' },
    { clave: 'whatsapp', etiqueta: 'WhatsApp' },
    { clave: 'web', etiqueta: 'Web' },
    { clave: 'otro', etiqueta: 'Otro' },
  ],
};
const NOMBRE_CLASIFICACION = {
  tipo_datos_origen: 'el tipo de datos de origen',
  modo_relevamiento: 'el modo de relevamiento',
};

function etiquetaDeOrigen(campo, valor, otro) {
  if (!valor) return null;
  const etiqueta = OPCIONES_CARGA[campo].find((o) => o.clave === valor)?.etiqueta || valor;
  return valor === 'otro' && otro ? `${etiqueta}: ${otro}` : etiqueta;
}

function datosDeOrigen(carga) {
  const salida = {};
  Object.keys(OPCIONES_CARGA).forEach((campo) => {
    salida[campo] = carga[campo] || null;
    salida[`${campo}_otro`] = carga[`${campo}_otro`] || null;
    salida[`${campo}_etiqueta`] = etiquetaDeOrigen(campo, carga[campo], carga[`${campo}_otro`]);
  });
  return salida;
}

/* Las mismas reglas que `cargas._clasificacion`. */
function clasificacionDemo(campo, valor, otro) {
  const nombre = NOMBRE_CLASIFICACION[campo];
  valor = (valor || '').toString().trim().toLowerCase();
  if (!valor) throw new ErrorDemo(`Falta indicar ${nombre} de la carga.`, 400);
  if (!OPCIONES_CARGA[campo].some((o) => o.clave === valor)) {
    throw new ErrorDemo(`${nombre[0].toUpperCase()}${nombre.slice(1)} no es válido: '${valor}'.`, 400);
  }
  if (valor !== 'otro') return [valor, null];
  otro = (otro || '').toString().trim();
  if (!otro) throw new ErrorDemo(`Elegiste «Otro» para ${nombre}: especificá cuál.`, 400);
  return [valor, otro];
}

/* R-TEM — las mismas reglas que `tematicas.normalizar` y
   `tematicas.guardar`, en el doble: minúsculas, espacios simples, y lo que
   difiere solo en tildes reutiliza la existente. */
const normalizarTematica = (nombre) => String(nombre || '').replace(/\s+/g, ' ')
  .trim().replace(/^[\s.,;:·"'«»]+|[\s.,;:·"'«»]+$/g, '').toLowerCase();

function tematicasDe(cargaId) {
  return bd.cargaTematicas.filter((v) => v.carga_id === cargaId).map((v) => {
    const t = bd.tematicas.find((x) => x.id === v.tematica_id);
    return { id: t.id, nombre: t.nombre, origen: v.origen, creado_en: v.creado_en,
             es_especial: Boolean(t.es_especial), preguntas: v.preguntas || [],
             personas: null };
  }).sort((a, b) => a.nombre.localeCompare(b.nombre));
}

function guardarTematicasDemo(cargaId, items) {
  if (!Array.isArray(items)) throw new ErrorDemo('Mandá la lista de temáticas.', 400);
  const elegidas = new Map();
  items.forEach((crudo) => {
    const nombre = normalizarTematica(typeof crudo === 'string' ? crudo : crudo.nombre);
    if (nombre.length < 2) throw new ErrorDemo(`La temática '${nombre}' es demasiado corta.`, 400);
    if (nombre.length > 80) throw new ErrorDemo('La temática es demasiado larga.', 400);
    let tematica = bd.tematicas.find((t) => t.nombre === nombre)
      || bd.tematicas.find((t) => sinTildes(t.nombre) === sinTildes(nombre));
    if (!tematica) {
      tematica = { id: siguiente('tematica'), nombre, creado_en: ahora() };
      bd.tematicas.push(tematica);
    }
    if (typeof crudo !== 'string' && crudo.es_especial != null) {
      tematica.es_especial = Boolean(crudo.es_especial);
    }
    if (!elegidas.has(tematica.id)) {
      elegidas.set(tematica.id, {
        origen: (typeof crudo === 'string' ? null : crudo.origen) || 'manual',
        preguntas: typeof crudo === 'string' ? null : crudo.preguntas,
      });
    }
  });
  bd.cargaTematicas = bd.cargaTematicas.filter(
    (v) => v.carga_id !== cargaId || elegidas.has(v.tematica_id));
  elegidas.forEach(({ origen, preguntas }, tematicaId) => {
    let vinculo = bd.cargaTematicas.find((v) => v.carga_id === cargaId && v.tematica_id === tematicaId);
    if (!vinculo) {
      vinculo = { carga_id: cargaId, tematica_id: tematicaId, origen, creado_en: ahora(), preguntas: [] };
      bd.cargaTematicas.push(vinculo);
    }
    if (Array.isArray(preguntas)) vinculo.preguntas = preguntas;
  });
  return tematicasDe(cargaId);
}

function resumenCarga(carga) {
  const suyos = bd.vinculos.filter((v) => v.carga_id === carga.id
    && bd.personas.some((p) => p.id_persona === v.id_persona));
  const encuesta = bd.encuestas.find((e) => e.id === carga.encuesta_id);
  // R-EU.2 — los datos del estudio son de la encuesta.
  const delEstudio = encuesta ? {
    fecha_estudio: encuesta.fecha_campo, publico_objetivo: encuesta.publico_objetivo,
    encuesta: encuesta.nombre, encuesta_tipo: encuesta.tipo, clientes: encuesta.clientes,
  } : {};
  return {
    fecha_estudio: null, publico_objetivo: null, ...carga, ...delEstudio, ...datosDeOrigen(carga),
    personas_creadas: suyos.filter((v) => v.origen === 'creada').length,
    personas_reutilizadas: suyos.filter((v) => v.origen === 'reutilizada').length,
    personas: suyos.length,
    // D94 · R-INC.5 — los que ya estaban en cargas anteriores de la encuesta.
    personas_repetidas: suyos.filter((v) => v.origen === 'repetida').length,
    provisoria: Boolean(carga.provisoria),
    resumen_personas: resumenDePersonasDemo(suyos),
    tematicas: tematicasDe(carga.id),
    clientes: clientesDeIds(encuesta ? encuesta.clientes : carga.clientes),
  };
}

/* R-CLI.1 — los nombres que llegan → ids del vocabulario (los nuevos se
   crean). Misma regla que el servidor: minúsculas, un espacio, y una
   variante que difiere solo en tildes reutiliza la existente. */
function clientesDemo(nombres = []) {
  const ids = [];
  nombres.forEach((crudo) => {
    const nombre = String(crudo || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!nombre) return;
    let cliente = bd.clientes.find((c) => sinTildes(c.nombre) === sinTildes(nombre));
    if (!cliente) {
      cliente = { id: bd.clientes.length + 1, nombre };
      bd.clientes.push(cliente);
    }
    if (!ids.includes(cliente.id)) ids.push(cliente.id);
  });
  return ids;
}

function origenDe(idPersona) {
  const estudios = bd.vinculos.filter((v) => v.id_persona === idPersona).map((v) => {
    const carga = bd.cargas.find((c) => c.id === v.carga_id) || {};
    return {
      carga_id: v.carga_id, nombre: carga.nombre, fecha_estudio: carga.fecha_estudio || null,
      publico_objetivo: carga.publico_objetivo || null, ...datosDeOrigen(carga),
      origen: v.origen, vinculado_en: v.creado_en,
    };
  });
  return {
    estudios,
    aviso: estudios.length ? null
      : 'No hay registro de la carga de la que proviene. El vínculo entre personas y '
        + 'cargas se registra desde la versión R-ORG; lo que se cargó antes no dejó '
        + 'constancia, y no se reconstruye para no inventar un origen.',
  };
}

/* R-CAR.4 — las cargas de una persona, la más reciente primero, con sus
   clientes y temáticas. En la demo no hay temáticas por persona: van las de
   la carga. Sin carga que la haya creado, se la cuenta como alta manual. */
function cargasDeDemo(idPersona) {
  const fecha = (c) => c.fecha_estudio || (c.creado_en || '').slice(0, 10);
  // D94 · R-INC.4 — cada encuesta una vez, con su primera carga; las
  // posteriores van en la nota.
  const porEncuesta = new Map();
  bd.vinculos.filter((v) => v.id_persona === idPersona)
    .map((v) => ({ v, carga: bd.cargas.find((c) => c.id === v.carga_id) || {} }))
    .sort((a, b) => a.carga.id - b.carga.id)
    .forEach(({ v, carga }) => {
      const ya = porEncuesta.get(carga.encuesta_id);
      if (ya) {
        ya.posteriores.push({ carga_id: carga.id, nombre: carga.nombre, vinculado_en: v.creado_en });
        return;
      }
      const resumen = resumenCarga(carga);
      porEncuesta.set(carga.encuesta_id, {
        carga_id: v.carga_id, nombre: carga.nombre, encuesta_id: carga.encuesta_id,
        encuesta: resumen.encuesta, fecha_estudio: carga.fecha_estudio || null,
        origen: v.origen, vinculado_en: v.creado_en, _fecha: fecha(carga),
        clientes: resumen.clientes, tematicas: [], posteriores: [],
      });
    });
  const cargas = [...porEncuesta.values()]
    .sort((a, b) => String(b._fecha).localeCompare(String(a._fecha)))
    .map(({ _fecha, ...c }) => ({
      ...c,
      nota_posteriores: c.posteriores.length
        ? `también en ${c.posteriores.length} carga${c.posteriores.length === 1 ? '' : 's'} `
          + `posterior${c.posteriores.length === 1 ? '' : 'es'} de esta encuesta` : null,
    }));
  const persona = bd.personas.find((p) => p.id_persona === idPersona) || {};
  return {
    cargas,
    otros_ingresos: cargas.some((c) => c.origen === 'creada') ? []
      : [{ via: 'alta_manual', etiqueta: 'Alta manual', fecha: persona.creado_en, detalle: null }],
    aviso: cargas.length ? null : origenDe(idPersona).aviso,
  };
}

/* R-CAR.3 — de qué otras cargas vienen los reutilizados de una. */
function reutilizadosDemo(cargaId) {
  const suyos = bd.vinculos.filter((v) => v.carga_id === cargaId && v.origen === 'reutilizada');
  const conteo = new Map();
  let sinPrevia = 0;
  suyos.forEach((v) => {
    const previas = bd.vinculos.filter((o) => o.id_persona === v.id_persona
      && o.carga_id !== cargaId && (o.creado_en < v.creado_en
        || (o.creado_en === v.creado_en && o.carga_id < cargaId)));
    if (!previas.length) sinPrevia += 1;
    previas.forEach((o) => conteo.set(o.carga_id, (conteo.get(o.carga_id) || 0) + 1));
  });
  return {
    carga_id: cargaId, reutilizados: suyos.length,
    cargas: [...conteo.entries()].map(([id, personas]) => {
      const carga = bd.cargas.find((c) => c.id === id) || {};
      return { carga_id: id, nombre: carga.nombre, fecha_estudio: carga.fecha_estudio || null, personas };
    }).sort((a, b) => b.personas - a.personas),
    sin_carga_previa: sinPrevia,
    sin_carga_previa_etiqueta: 'sin carga previa: landing, alta manual o encuesta',
    nota: 'Una persona puede aparecer en más de una carga.',
  };
}

/* El celular en un formato comparable: dígitos, sin el 598 ni el 0 de
   larga distancia. Una celda con palabras no es un identificador. */
function celularDemo(valor) {
  const texto = String(valor || '').trim();
  if (!/^\+?[\d\s().-]+$/.test(texto)) return null;
  const digitos = texto.replace(/\D/g, '').replace(/^00/, '').replace(/^598/, '')
    .replace(/^0/, '');
  return digitos.length >= 8 ? digitos : null;
}

function ingestarEn(encuesta, cuerpo, { sinPanel }) {
  const encuestaId = encuesta.id;
  const columnaId = cuerpo.columna_id || 'id_en_origen';
  const filas = cuerpo.filas || [];

  // Addendum de R3.9: lo marcado como demográfico no se ingesta al store
  // semántico. Su valor va a la ficha, y solo si el campo estaba vacío.
  const demograficas = cuerpo.demograficas || {};
  const excluidas = [];
  const preguntas = (cuerpo.preguntas || []).filter((p) => {
    if (!demograficas[p.codigo]) return true;
    excluidas.push(p.codigo);
    return false;
  });
  const opcionesDemograficas = {};
  (cuerpo.preguntas || []).forEach((p) => {
    if (demograficas[p.codigo]) opcionesDemograficas[p.codigo] = p.opciones || {};
  });

  // R3.12 — qué trae la columna de identidad. El default es `alias`.
  const tipo = cuerpo.tipo_identificador || 'alias';
  const mapa = {};
  let aliasRegistrados = 0;
  if (tipo === 'alias') {
    // La unión de los convocados y de los alias de campo: quien respondió sin
    // haber sido convocado también tiene que resolver a su id_persona, que es
    // de lo que depende el addendum de R3.9.
    bd.alias.forEach((a) => { mapa[a.id_en_origen] = a.id_persona; });
    bd.participaciones.filter((p) => p.encuesta_id === encuestaId).forEach((p) => {
      const alias = bd.alias.find((a) => a.id_persona === p.id_persona);
      if (alias) mapa[alias.id_en_origen] = p.id_persona;
    });
  } else {
    filas.forEach((fila) => {
      const valor = String(fila[columnaId] || '').trim();
      if (!valor) return;
      if (tipo === 'celular') {
        // Lo mismo que `ingesta._resolver_por_celular`, en chico: se compara
        // normalizado y solo con una titular.
        const numero = celularDemo(valor);
        const titulares = numero
          ? bd.personas.filter((p) => celularDemo(p.celular) === numero) : [];
        if (titulares.length === 1) mapa[valor] = titulares[0].id_persona;
        return;
      }
      const persona = tipo === 'id_persona'
        ? bd.personas.find((p) => p.id_persona === valor)
        : tipo === 'documento'
          ? bd.personas.find((p) => p.documento === valor)
          : bd.personas.find(
              (p) => (p.email || '').toLowerCase() === valor.toLowerCase());
      if (!persona) return;
      mapa[valor] = persona.id_persona;
      // R3.12.c — la carga por llave natural deja sembrado el alias.
      if ((tipo === 'documento' || tipo === 'email') && cuerpo.origen
          && !bd.alias.some((a) => a.origen === cuerpo.origen && a.id_en_origen === valor)) {
        bd.alias.push({
          id_persona: persona.id_persona, origen: cuerpo.origen, id_en_origen: valor,
        });
        aliasRegistrados++;
      }
    });
  }

  let cuestionario = bd.semantica.cuestionarios.find((c) => c.ref_estudio === encuesta.ref_estudio);
  if (!cuestionario) {
    cuestionario = {
      id: siguiente('semantica'), nombre: encuesta.nombre,
      fecha_campo: encuesta.fecha_campo, ref_estudio: encuesta.ref_estudio,
    };
    bd.semantica.cuestionarios.push(cuestionario);
  }
  preguntas.forEach((p) => {
    if (!bd.semantica.preguntas.some((q) => q.cuestionario_id === cuestionario.id && q.codigo === p.codigo)) {
      bd.semantica.preguntas.push({ id: siguiente('semantica'), cuestionario_id: cuestionario.id, ...p });
    }
  });

  const sinMapear = [];
  const motivos = {};
  const sinConsentimiento = new Set();
  const ingestados = new Set();
  const resueltos = new Set();
  let escritas = 0;

  filas.forEach((fila) => {
    const idOrigen = String(fila[columnaId] || '').trim();
    const idPersona = mapa[idOrigen];
    if (idPersona) resueltos.add(idPersona);
    if (!idPersona) {
      if (idOrigen) {
        sinMapear.push(idOrigen);
        motivos[idOrigen] = tipo === 'alias' ? 'sin_alias_para_ese_origen'
          : (tipo === 'id_persona' && !/^[0-9a-f-]{36}$/i.test(idOrigen))
            || (tipo === 'celular' && !celularDemo(idOrigen))
            ? 'formato_invalido'
            : tipo === 'celular' && bd.personas.filter(
              (p) => celularDemo(p.celular) === celularDemo(idOrigen)).length > 1
              ? 'celular_compartido' : 'no_encontrado';
      }
      return;
    }
    if (!vigente(idPersona, 'uso_semantico')) { sinConsentimiento.add(idPersona); return; }

    let individuo = bd.semantica.individuos.find((i) => i.id_persona === idPersona);
    if (!individuo) {
      individuo = { id: siguiente('semantica'), id_persona: idPersona };
      bd.semantica.individuos.push(individuo);
    }
    preguntas.forEach((pregunta) => {
      const crudo = fila[pregunta.codigo];
      if (crudo === undefined || crudo === null || String(crudo).trim() === '') return;
      const etiqueta = pregunta.opciones?.[String(crudo).trim()] ?? String(crudo).trim();
      const preguntaSemantica = bd.semantica.preguntas.find(
        (q) => q.cuestionario_id === cuestionario.id && q.codigo === pregunta.codigo);
      const existente = bd.semantica.respuestas.find(
        (r) => r.individuo_id === individuo.id && r.pregunta_id === preguntaSemantica.id);
      const texto = `${pregunta.texto} → ${etiqueta}`;
      if (existente) {
        existente.valor_texto = etiqueta;
        existente.texto_embebido = texto;
      } else {
        bd.semantica.respuestas.push({
          individuo_id: individuo.id, pregunta_id: preguntaSemantica.id,
          valor_texto: etiqueta, texto_embebido: texto, embedding: '[…512 dims…]',
        });
      }
      escritas++;
    });
    ingestados.add(idPersona);
  });

  // ── Addendum de R3.9: membresía y participación ──
  // Quien respondió pertenece al panel de la encuesta, y su respuesta queda
  // registrada aunque nadie lo haya convocado. Una baja no se reactiva.
  let membresiasNuevas = 0;
  let membresiasExistentes = 0;
  const membresiasEnBaja = [];
  let participacionesNuevas = 0;
  let participacionesActualizadas = 0;

  // R3.13 — en una carga sin panel esto no corre: no hay panel al que
  // incorporar y no hubo ola que participar. Es exactamente lo que ese flujo
  // existe para no hacer.
  if (!sinPanel) ingestados.forEach((idPersona) => {
    const membresia = bd.membresias.find(
      (m) => m.panel_id === encuesta.panel_id && m.id_persona === idPersona);
    if (!membresia) {
      bd.membresias.push({
        panel_id: encuesta.panel_id, id_persona: idPersona,
        estado: 'activo', fecha_alta: ahora(), fecha_baja: null,
      });
      membresiasNuevas++;
    } else if (membresia.estado === 'baja') {
      membresiasEnBaja.push(idPersona);
    } else {
      membresiasExistentes++;
    }

    const participacion = bd.participaciones.find(
      (p) => p.encuesta_id === encuestaId && p.id_persona === idPersona);
    if (participacion) {
      participacion.respondio = true;
      participacion.respondio_en = participacion.respondio_en || ahora();
      participacionesActualizadas++;
    } else {
      bd.participaciones.push({
        encuesta_id: encuestaId, id_persona: idPersona, origen: 'importacion',
        convocado: false, convocado_en: null, respondio: true, respondio_en: ahora(),
        calidad_estado: 'pendiente',
      });
      participacionesNuevas++;
    }
  });

  // ── Addendum de R3.9: los demográficos a la bóveda ──
  let completados = 0;
  const discrepancias = [];
  const yaVistos = new Set();
  filas.forEach((fila) => {
    const idPersona = mapa[String(fila[columnaId] || '').trim()];
    if (!idPersona || yaVistos.has(idPersona)) return;
    yaVistos.add(idPersona);
    const persona = bd.personas.find((p) => p.id_persona === idPersona);
    if (!persona) return;
    Object.entries(demograficas).forEach(([variable, campo]) => {
      if (campo === SOLO_EXCLUIR) return;
      const valor = valorDemografico(
        campo, fila[variable], opcionesDemograficas[variable]);
      if (!valor) return;
      if (!persona[campo]) { persona[campo] = valor; completados++; return; }
      if (String(persona[campo]).trim().toLowerCase() !== valor.toLowerCase()) {
        discrepancias.push({
          id_persona: idPersona, campo,
          en_boveda: String(persona[campo]).toLowerCase(),
          en_el_archivo: valor.toLowerCase(),
        });
      }
    });
  });

  return {
    encuesta_id: encuestaId, ref_estudio: encuesta.ref_estudio,
    respuestas_escritas: escritas,
    resueltos: [...resueltos],
    excluidas_por_demografica: excluidas.sort(),
    demograficos_completados: completados,
    discrepancias_demograficas: discrepancias,
    personas: bd.semantica.individuos.length,
    preguntas: preguntas.length,
    tipo_identificador: tipo,
    alias_registrados: aliasRegistrados,
    sin_mapear: [...new Set(sinMapear)],
    sin_mapear_detalle: [...new Set(sinMapear)].map(
      (i) => ({ id_en_origen: i, motivo: motivos[i] })),
    sin_consentimiento: [...sinConsentimiento],
    ...(sinPanel ? {} : {
      membresias_nuevas: membresiasNuevas,
      membresias_existentes: membresiasExistentes,
      membresias_en_baja: membresiasEnBaja,
      participaciones_nuevas: participacionesNuevas,
      participaciones_actualizadas: participacionesActualizadas,
    }),
  };
}

/* ── Vistas ─────────────────────────────────────────────────────── */

const tramoEtario = (fechaNacimiento) => {
  if (!fechaNacimiento) return null;
  const edad = Math.floor((Date.now() - new Date(fechaNacimiento).getTime()) / 31557600000);
  if (edad < 18) return '<18';
  if (edad < 25) return '18-24';
  if (edad < 35) return '25-34';
  if (edad < 45) return '35-44';
  if (edad < 55) return '45-54';
  if (edad < 65) return '55-64';
  return '65+';
};

/* R3.14 — los atributos efectivos de una persona, con su procedencia. En la
   copia demo se derivan de la ficha; contra el servidor salen de
   `v_atributo_persona`, que es donde vive la precedencia de R3.14.g. */
function atributosDe(persona) {
  const salida = [];
  const agregar = (clave, valor, procedencia = 'cargado') => {
    if (valor === null || valor === undefined || valor === '') return;
    const atributo = bd.atributos.find((a) => a.clave === clave);
    if (!atributo) return;
    const categoria = (atributo.categorias || []).find((c) => c.clave === String(valor));
    salida.push({
      clave, etiqueta: atributo.etiqueta, tipo: atributo.tipo,
      es_especial: atributo.es_especial,
      valor: String(valor),
      etiqueta_valor: categoria ? categoria.etiqueta : String(valor),
      valor_num: clave === 'edad' ? Number(valor) : null,
      valor_fecha: null,
      valor_crudo: persona.crudos?.[clave] ?? null,
      origen: persona.origen_atributos?.[clave] || 'alta',
      procedencia, fecha_referencia: null,
    });
  };
  agregar('sexo', persona.sexo);
  agregar('localidad', persona.localidad);
  if (persona.fecha_nacimiento) {
    const edad = Math.floor(
      (Date.now() - new Date(persona.fecha_nacimiento).getTime()) / 31557600000);
    agregar('edad', edad, 'derivado');
    agregar('tramo_etario', tramoEtario(persona.fecha_nacimiento), 'derivado');
  }
  Object.entries(persona.atributos || {}).forEach(([clave, valor]) =>
    agregar(clave, valor));
  return salida;
}

const resumenPersona = (p) => ({
  id_persona: p.id_persona, nombre: p.nombre, documento: p.documento,
  email: p.email, sexo: p.sexo, localidad: p.localidad,
  tramo_etario: tramoEtario(p.fecha_nacimiento),
  consiente_contacto: vigente(p.id_persona, 'contacto_participacion'),
  consiente_semantico: vigente(p.id_persona, 'uso_semantico'),
  paneles: bd.membresias.filter((m) => m.id_persona === p.id_persona && m.estado === 'activo').length,
});

/* ── Router del demo ────────────────────────────────────────────── */

class ErrorDemo extends Error {
  constructor(mensaje, status = 400, detalle) {
    super(mensaje);
    this.status = status;
    this.cuerpo = { error: 'demo', mensaje, detalle };
    // Las páginas leen `error.detalle` (lo pone `ErrorApi` en api.js). En modo
    // demo el error viaja tal cual, así que se expone en el mismo lugar.
    this.detalle = detalle;
  }
}

let sembrado = false;

export async function responder(metodo, camino, cuerpo = {}, consulta = {}) {
  if (!sembrado) { sembrar(); sembrado = true; }
  await new Promise((r) => setTimeout(r, 120)); // latencia simulada
  const partes = camino.split('/').filter(Boolean);
  const clave = `${metodo} ${camino}`;

  // D85 — la convocatoria desde la encuesta: estado, panelistas a mano,
  // mensajes y su envío.
  const convocatoria = responderConvocatoriaDemo(metodo, partes, cuerpo || {}, consulta || {});
  if (convocatoria !== undefined) return convocatoria;

  if (clave === 'GET /yo') {
    return { uid: 'demo', email: 'demo@equipos.com.uy', rol: 'admin', nombre: 'Modo demo' };
  }

  if (metodo === 'GET' && partes[0] === 'panelistas' && partes.length === 1) {
    const q = (consulta.q || '').toLowerCase();
    const panelId = consulta.panel_id ? Number(consulta.panel_id) : null;
    let items = bd.personas.map(resumenPersona);
    // También por el id de una plataforma de campo (alias_origen).
    const aliasQueCoinciden = (id) => (q ? bd.alias.filter((a) => a.id_persona === id
      && String(a.id_en_origen || '').toLowerCase().includes(q))
      .map((a) => `${a.origen}: ${a.id_en_origen}`) : []);
    if (q) items = items.filter((p) => [p.nombre, p.email, p.documento]
      .some((v) => (v || '').toLowerCase().includes(q)) || aliasQueCoinciden(p.id_persona).length);
    items = items.map((p) => ({ ...p, ids_en_origen: aliasQueCoinciden(p.id_persona) }));
    if (panelId) {
      const miembros = new Set(bd.membresias
        .filter((m) => m.panel_id === panelId && m.estado === 'activo')
        .map((m) => m.id_persona));
      items = items.filter((p) => miembros.has(p.id_persona));
    }
    // R3.13.e — los que entraron por una carga y no son miembros de ningún
    // panel. Sin este filtro se mezclan con los panelistas y no hay forma de
    // ver a quiénes falta incorporar.
    if (['1', 'true'].includes(String(consulta.sin_panel || ''))) {
      items = items.filter((p) => !p.paneles);
    }
    // R-ORG.5 — los que provienen de una carga, creados o reutilizados.
    if (consulta.carga_id) {
      const deLaCarga = new Set(bd.vinculos
        .filter((v) => v.carga_id === Number(consulta.carga_id)).map((v) => v.id_persona));
      items = items.filter((p) => deLaCarga.has(p.id_persona)).map((p) => ({
        ...p,
        // R-CAR.2 — si esa carga la creó o la reutilizó.
        origen_en_carga: bd.vinculos.find((v) => v.id_persona === p.id_persona
          && v.carga_id === Number(consulta.carga_id))?.origen || null,
      }));
    }
    const desde = Number(consulta.desde || 0);
    const limite = Number(consulta.limite || 50);
    items = items.map((p) => ({ ...p, en_lista_negra: Boolean(listaNegraDe(p.id_persona)),
      campos_invalidos: camposInvalidosDemo(p.id_persona) }));
    // PEDIDO encuestas sin convocatoria — nombre sin letras, o un
    // identificador sin ninguna letra ni dígito.
    if (['1', 'true'].includes(String(consulta.identificador_invalido || ''))) {
      items = items.filter((p) => p.campos_invalidos.length);
    }
    return { total: items.length, items: items.slice(desde, desde + limite) };
  }

  if (metodo === 'GET' && partes[0] === 'panelistas' && partes.length === 2) {
    const persona = bd.personas.find((p) => p.id_persona === partes[1]);
    if (!persona) throw new ErrorDemo('No existe la persona.', 404);
    return {
      id_persona: persona.id_persona,
      lista_negra: listaNegraDe(persona.id_persona),
      sin_whatsapp: sinWhatsappDemo(persona.id_persona),
      persona: {
        documento: persona.documento, nombre: persona.nombre, sexo: persona.sexo,
        fecha_nacimiento: persona.fecha_nacimiento, localidad: persona.localidad,
        email: persona.email, celular: persona.celular,
        contacto: persona.contacto, observaciones: persona.observaciones,
      },
      creado_en: persona.creado_en,
      demografia: {
        tramo_etario: tramoEtario(persona.fecha_nacimiento),
        edad: persona.fecha_nacimiento
          ? Math.floor((Date.now() - new Date(persona.fecha_nacimiento).getTime()) / 31557600000)
          : null,
        // R3.14.g — de dónde sale el tramo. En la copia demo solo existe el
        // caso derivado, porque no hay cargas con edad declarada.
        procedencia_tramo: persona.fecha_nacimiento ? 'derivado' : null,
      },
      atributos: atributosDe(persona),
      // R4.4 — por dónde acepta que la contacten.
      canales: bd.canales.filter((c) => c.id_persona === persona.id_persona),
      paneles: bd.membresias.filter((m) => m.id_persona === persona.id_persona).map((m) => ({
        panel_id: m.panel_id,
        nombre: bd.paneles.find((p) => p.id === m.panel_id)?.nombre,
        estado: m.estado, fecha_alta: m.fecha_alta, fecha_baja: m.fecha_baja,
      })),
      alias: bd.alias
        .filter((a) => a.id_persona === persona.id_persona)
        .map((a) => ({ origen: a.origen, id_en_origen: a.id_en_origen })),
      consentimientos: bd.consentimientos
        .filter((c) => c.id_persona === persona.id_persona)
        .sort((a, b) => b.otorgado_en.localeCompare(a.otorgado_en)),
      // R-ORG.5 — de qué estudios proviene.
      origen: origenDe(persona.id_persona),
      cargas: cargasDeDemo(persona.id_persona),
      participacion: (() => {
        const suyas = bd.participaciones.filter((p) => p.id_persona === persona.id_persona);
        return {
          convocatorias: suyas.length,
          respondidas: suyas.filter((p) => p.respondio).length,
          ultimo_contacto: suyas.map((p) => p.convocado_en).sort().pop() || null,
        };
      })(),
    };
  }

  if (clave === 'POST /panelistas') {
    const datos = cuerpo.persona || {};
    if (!(cuerpo.consentimientos || []).length) {
      throw new ErrorDemo('El alta exige al menos un consentimiento.', 400);
    }
    // Dedup, mismo orden que el backend.
    let existente = datos.documento
      && bd.personas.find((p) => p.documento === datos.documento);
    let motivo = existente ? 'documento' : null;
    if (!existente && datos.email) {
      existente = bd.personas.find(
        (p) => (p.email || '').toLowerCase() === datos.email.toLowerCase());
      motivo = existente ? 'email' : null;
    }
    if (!existente && !datos.documento && !datos.email && datos.nombre && datos.fecha_nacimiento) {
      const candidatos = bd.personas.filter(
        (p) => (p.nombre || '').toLowerCase() === datos.nombre.toLowerCase()
          && p.fecha_nacimiento === datos.fecha_nacimiento);
      if (candidatos.length) {
        const revision = {
          id: siguiente('revision'), motivo: 'nombre_fecha_nacimiento',
          estado: 'pendiente', creado_en: ahora(),
          datos: { persona: datos, consentimientos: cuerpo.consentimientos, panel_id: cuerpo.panel_id },
          candidatos: candidatos.map((c) => ({
            id_persona: c.id_persona, nombre: c.nombre, localidad: c.localidad,
          })),
        };
        bd.revisiones.push(revision);
        return {
          estado: 'revision', revision_id: revision.id,
          motivo: revision.motivo, candidatos: revision.candidatos,
        };
      }
    }
    let idPersona;
    if (existente) {
      idPersona = existente.id_persona;
      Object.entries(datos).forEach(([campo, valor]) => {
        if (valor && !existente[campo]) existente[campo] = valor;
      });
    } else {
      idPersona = uuid();
      bd.personas.push({ id_persona: idPersona, ...datos, creado_en: ahora() });
    }
    cuerpo.consentimientos.forEach((c) => otorgar(idPersona, c.finalidad, c.version_texto));
    if (cuerpo.panel_id) agregarMiembro(Number(cuerpo.panel_id), idPersona);
    return {
      estado: existente ? 'reutilizada' : 'creada',
      id_persona: idPersona, motivo_dedup: motivo,
      consentimientos: [], campos_completados: [],
    };
  }

  if (metodo === 'PATCH' && partes[0] === 'panelistas' && partes.length === 2) {
    const persona = bd.personas.find((p) => p.id_persona === partes[1]);
    if (!persona) throw new ErrorDemo('No existe la persona.', 404);
    // Las claves de dedup solo se completan cuando están vacías.
    for (const campo of ['documento', 'email']) {
      if (!(campo in cuerpo)) continue;
      const nuevo = typeof cuerpo[campo] === 'string'
        ? (cuerpo[campo].trim() || null) : cuerpo[campo];
      const antes = persona[campo] ?? null;
      if (antes === null || nuevo === antes) continue;
      if (nuevo === null) {
        throw new ErrorDemo(
          `No se puede borrar el ${campo}: es una de las claves con las que el ` +
          'sistema reconoce a la persona.', 400);
      }
      throw new ErrorDemo(
        `El ${campo} ya está cargado y no se puede cambiar: es una de las claves ` +
        'con las que el sistema reconoce a la persona. Se puede completar cuando ' +
        'está vacío, no reemplazar.', 400);
    }
    // Y completar con un valor que ya es de otro choca.
    for (const campo of ['documento', 'email']) {
      const nuevo = (cuerpo[campo] || '').trim();
      if (!nuevo || (persona[campo] ?? null) !== null) continue;
      const otro = bd.personas.find((x) => x.id_persona !== persona.id_persona
        && (campo === 'email'
            ? (x.email || '').toLowerCase() === nuevo.toLowerCase()
            : x[campo] === nuevo));
      if (otro) {
        throw new ErrorDemo(
          `Ya hay otro panelista con ese ${campo}. Si es la misma persona, hay ` +
          'que unificar los dos registros.', 409);
      }
    }
    const modificados = [];
    Object.entries(cuerpo).forEach(([campo, valor]) => {
      const limpio = typeof valor === 'string' ? (valor.trim() || null) : valor;
      if (limpio !== (persona[campo] ?? null)) { persona[campo] = limpio; modificados.push(campo); }
    });
    return { id_persona: persona.id_persona, campos_modificados: modificados.sort() };
  }

  if (metodo === 'POST' && partes[0] === 'panelistas' && partes[2] === 'alias') {
    const origen = (cuerpo.origen || '').trim();
    const idEnOrigen = (cuerpo.id_en_origen || '').trim();
    if (!origen || !idEnOrigen) throw new ErrorDemo('Hacen falta el origen y el id.', 400);
    const duenio = bd.alias.find((a) => a.origen === origen && a.id_en_origen === idEnOrigen);
    if (duenio && duenio.id_persona !== partes[1]) {
      throw new ErrorDemo(
        `El id «${idEnOrigen}» de ${origen} ya está asignado a otro panelista.`, 409);
    }
    if (!duenio) bd.alias.push({ id_persona: partes[1], origen, id_en_origen: idEnOrigen });
    return { origen, id_en_origen: idEnOrigen };
  }

  if (metodo === 'DELETE' && partes[0] === 'panelistas' && partes[2] === 'alias') {
    const origen = decodeURIComponent(partes[3] || '');
    const idEnOrigen = decodeURIComponent(partes[4] || '');
    const antes = bd.alias.length;
    bd.alias = bd.alias.filter((a) => !(
      a.id_persona === partes[1] && a.origen === origen && a.id_en_origen === idEnOrigen));
    if (bd.alias.length === antes) throw new ErrorDemo('La persona no tiene ese alias.', 404);
    return { origen, id_en_origen: idEnOrigen, estado: 'borrado' };
  }

  if (clave === 'GET /revisiones') {
    const filtro = consulta.estado || 'pendiente';
    return { items: bd.revisiones.filter((r) => !filtro || r.estado === filtro) };
  }

  if (metodo === 'POST' && partes[0] === 'revisiones' && partes[2] === 'resolver') {
    const revision = bd.revisiones.find((r) => r.id === Number(partes[1]));
    if (!revision) throw new ErrorDemo('No existe el alta en revisión.', 404);
    if (revision.estado !== 'pendiente') throw new ErrorDemo('Ya fue resuelta.', 409);
    if (cuerpo.decision === 'descartar') {
      revision.estado = 'descartada';
      return { estado: 'descartada', revision_id: revision.id };
    }
    let idPersona = cuerpo.id_persona;
    if (cuerpo.decision === 'crear') {
      idPersona = uuid();
      bd.personas.push({ id_persona: idPersona, ...revision.datos.persona, creado_en: ahora() });
      revision.estado = 'creada';
    } else {
      revision.estado = 'fusionada';
    }
    (revision.datos.consentimientos || []).forEach(
      (c) => otorgar(idPersona, c.finalidad, c.version_texto));
    if (revision.datos.panel_id) agregarMiembro(Number(revision.datos.panel_id), idPersona);
    revision.id_persona = idPersona;
    return { estado: revision.estado, revision_id: revision.id, id_persona: idPersona };
  }

  if (clave === 'GET /paneles') {
    // R-EU.8 — los archivados no se ven salvo que se pidan.
    const conArchivados = ['1', 'true'].includes(String(consulta.incluir_archivados || ''));
    return {
      items: bd.paneles.filter((p) => conArchivados || p.estado !== 'archivado').map((p) => ({
        ...p,
        miembros: bd.membresias.filter((m) => m.panel_id === p.id && m.estado === 'activo').length,
        encuestas: bd.encuestas.filter((e) => e.panel_id === p.id).length,
      })),
    };
  }

  if (clave === 'POST /paneles') return { ...crearPanel(cuerpo.nombre, cuerpo.descripcion), miembros: 0 };

  if (metodo === 'GET' && partes[0] === 'paneles' && partes.length === 2) {
    const panel = bd.paneles.find((p) => p.id === Number(partes[1]));
    if (!panel) throw new ErrorDemo('No existe el panel.', 404);
    return panel;
  }

  if (metodo === 'GET' && partes[0] === 'paneles' && partes[2] === 'miembros') {
    const panelId = Number(partes[1]);
    const filtro = consulta.estado || 'activo';
    return {
      items: bd.membresias
        .filter((m) => m.panel_id === panelId && (!filtro || m.estado === filtro))
        .map((m) => {
          const persona = bd.personas.find((p) => p.id_persona === m.id_persona);
          return { ...resumenPersona(persona), estado: m.estado, fecha_alta: m.fecha_alta };
        }),
    };
  }

  if (metodo === 'POST' && partes[0] === 'paneles' && partes[2] === 'miembros') {
    const panelId = Number(partes[1]);
    return { agregados: (cuerpo.ids_persona || []).map((id) => agregarMiembro(panelId, id)) };
  }

  if (metodo === 'DELETE' && partes[0] === 'paneles' && partes[2] === 'miembros') {
    const membresia = bd.membresias.find(
      (m) => m.panel_id === Number(partes[1]) && m.id_persona === partes[3]);
    if (!membresia) throw new ErrorDemo('No tiene membresía activa.', 404);
    membresia.estado = 'baja';
    membresia.fecha_baja = ahora();
    return { panel_id: membresia.panel_id, id_persona: membresia.id_persona, estado: 'baja' };
  }

  if (metodo === 'PATCH' && partes[0] === 'paneles') {
    const panel = bd.paneles.find((p) => p.id === Number(partes[1]));
    if (!panel) throw new ErrorDemo('No existe el panel.', 404);
    if (cuerpo.estado === 'archivado' && bd.encuestas.some(
      (e) => e.panel_id === panel.id && e.estado === 'en_campo')) {
      throw new ErrorDemo('El panel tiene encuestas en campo: cerralas antes de archivarlo.', 409,
        { motivo: 'encuestas_en_campo' });
    }
    panel.estado = cuerpo.estado;
    return panel;
  }

  if (clave === 'GET /encuestas') {
    const panelId = consulta.panel_id ? Number(consulta.panel_id) : null;
    return {
      items: bd.encuestas
        // D92 — la encuesta automática de una carga sin confirmar no se lista.
        .filter((e) => !e.provisoria)
        .filter((e) => !panelId || e.panel_id === panelId)
        .filter((e) => !consulta.tipo || e.tipo === consulta.tipo)
        // R-ENC.2 — por estado y por cliente, combinados.
        .filter((e) => !consulta.estado || e.estado === consulta.estado)
        .filter((e) => !consulta.cliente_id
          || (e.clientes || []).map(Number).includes(Number(consulta.cliente_id)))
        .map((e) => ({
          ...e,
          panel: bd.paneles.find((p) => p.id === e.panel_id)?.nombre ?? null,
          panel_estado: bd.paneles.find((p) => p.id === e.panel_id)?.estado ?? null,
          ...conteosDeEncuesta(e.id),
          con_convocatoria: conteosDeEncuesta(e.id).convocados > 0,
          cargas: bd.cargas.filter((c) => c.encuesta_id === e.id).length,
          clientes: clientesDeIds(e.clientes),
        })),
    };
  }

  if (clave === 'POST /encuestas') {
    // R-AU.3 — de panel o independiente (vacía, origen «manual»).
    const independiente = cuerpo.tipo === 'independiente';
    const panel = independiente ? null : bd.paneles.find((p) => p.id === Number(cuerpo.panel_id));
    if (panel?.estado === 'archivado') {
      throw new ErrorDemo('El panel está archivado: no recibe encuestas ni convocatorias.', 409);
    }
    if (!String(cuerpo.nombre || '').trim()) throw new ErrorDemo('La encuesta necesita un nombre.', 400);
    // R-PAR.2 — la fecha de campo es obligatoria (`encuestas.exigir_fecha_de_campo`).
    if (!cuerpo.fecha_campo) throw new ErrorDemo('La encuesta necesita su fecha de campo: ubica sus respuestas en el tiempo y es '
      + 'lo que mira la consulta por historia de participación.', 400);
    const encuesta = crearEncuesta(independiente ? null : Number(cuerpo.panel_id), cuerpo.nombre,
      cuerpo.fecha_campo, {
        ...(independiente ? { origen: 'manual' } : {}),
        publico_objetivo: (cuerpo.publico_objetivo || '').trim() || null,
        descripcion: (cuerpo.descripcion || '').trim() || null,
        url_alchemer: (cuerpo.url_alchemer || '').trim() || null,
        clientes: clientesDemo(cuerpo.clientes),
      });
    const vinculo = cuerpo.alchemer_id
      ? vincularAlchemerDemo(encuesta, cuerpo.alchemer_id, cuerpo.alchemer_enlace_id) : null;
    return { ...encuestaCompleta(encuesta), ...(vinculo ? { alchemer: vinculo } : {}) };
  }

  /* R-WA (D98) — la bandeja de WhatsApp y las respuestas de una encuesta
     como `.sav`. */
  if (clave === 'GET /whatsapp/flows') {
    const grupos = new Map();
    bd.whatsapp.forEach((w) => {
      const k = w.encuesta_id ? `encuesta:${w.encuesta_id}` : `grupo:${w.grupo}`;
      const g = grupos.get(k) || { clave: k, tipo: w.encuesta_id ? 'encuesta' : 'grupo',
        encuesta_id: w.encuesta_id, nombre: origenDemo(w), respuestas: 0, comentarios: 0,
        inconsistencias: 0, ultima: w.recibido_en };
      g[w.tipo === 'flow' ? 'respuestas' : 'comentarios'] += 1;
      if (w.recibido_en > g.ultima) g.ultima = w.recibido_en;
      grupos.set(k, g);
    });
    return { items: [...grupos.values()].sort((a, b) => b.ultima.localeCompare(a.ultima)),
             avisos: { pendientes: 0, fallidos: bd.avisosWhatsappFallidos,
                       ultimo: bd.whatsapp.map((w) => w.recibido_en).sort().pop() || null },
             configurado: true, conservacion: { afuera_dias: 180, aviso_dias: 30 },
             purgado: { entrantes: 0, avisos: 0 } };
  }
  if (clave === 'GET /whatsapp/respuestas') return respuestasBandejaDemo(consulta);
  if (clave === 'GET /whatsapp/comentarios') {
    return { filas: filtrarBandejaDemo(consulta, 'comentario').map((w) => ({
      id: w.id, recibido_en: w.recibido_en, telefono: w.telefono, texto: w.texto,
      id_persona: w.id_persona, origen: origenDemo(w),
      mensaje: bd.mensajes.find((m) => m.id === w.encuesta_mensaje_id)?.nombre || null })) };
  }
  if (clave === 'POST /whatsapp/exportacion') {
    const tipo = cuerpo.tipo || 'flow';
    let csv;
    let filas;
    if (tipo === 'flow') {
      const d = respuestasBandejaDemo(cuerpo);
      filas = d.filas.length;
      csv = [['fecha', 'telefono', 'encuesta_o_plantilla', 'token', 'inconsistencia', ...d.columnas],
        ...d.filas.map((f) => [f.recibido_en, f.telefono, f.origen, f.token || '',
          f.inconsistencia || '', ...d.columnas.map((c) => f.campos[c])])];
    } else {
      const d = filtrarBandejaDemo(cuerpo, 'comentario');
      filas = d.length;
      csv = [['fecha', 'telefono', 'encuesta_o_plantilla', 'texto'],
        ...d.map((w) => [w.recibido_en, w.telefono, origenDemo(w), w.texto])];
    }
    bd.exportacionesWhatsapp.push({ creado_en: ahora(), filtro: { ...cuerpo }, filas });
    return { filas, nombre: `whatsapp_${tipo}.csv`,
             csv: csv.map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
               .join('\n') };
  }
  if (clave === 'POST /whatsapp/avisos/reprocesar') {
    const n = bd.avisosWhatsappFallidos;
    bd.avisosWhatsappFallidos = 0;
    return { reprocesados: n, procesados: n, fallidos: 0 };
  }
  if (metodo === 'GET' && partes[0] === 'encuestas' && partes[2] === 'whatsapp' && partes[3] === 'resumen') {
    const r = resumenWhatsappDemo(Number(partes[1]));
    delete r.filas_demo;
    return r;
  }
  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'whatsapp' && partes[3] === 'archivo') {
    return savDeWhatsappDemo(Number(partes[1]));
  }
  if (metodo === 'POST' && partes[0] === 'cargas' && partes[2] === 'analizar') {
    const sav = savDemo(cuerpo.archivo_base64);
    if (!sav) throw new ErrorDemo('La demo no lee archivos .sav: probá con un .csv o un .xlsx.', 400);
    return sav.analisis;
  }

  /* R-ALC (D97) — buscar y ver encuestas de Alchemer, vincular, actualizar
     y proponer temáticas con su cuestionario. */
  // D99 · R-ALB.2 — el catálogo: activas por defecto, recientes primero.
  if (clave === 'GET /alchemer/encuestas') {
    const q = sinTildes(String(consulta.q || '').toLowerCase());
    const todas = ['1', 'true', 1, true].includes(consulta.todas);
    const items = CATALOGO_ALCHEMER_DEMO
      .filter((a) => !q || sinTildes(a.titulo.toLowerCase()).includes(q) || a.id === q)
      .filter((a) => todas || a.estado !== 'Closed')
      .sort((x, y) => y.modificada.localeCompare(x.modificada));
    return { configurado: true, avisos: [], items: items.slice(0, 50), hay_mas: items.length > 50,
             en_catalogo: CATALOGO_ALCHEMER_DEMO.length, sincronizacion: estadoSincronizacionDemo() };
  }
  if (clave === 'GET /alchemer/sincronizacion') return estadoSincronizacionDemo();
  if (clave === 'POST /alchemer/sincronizacion') {
    if (sincronizacionDemo.ultima.estado !== 'en_curso') {
      sincronizacionDemo.ultima = { id: sincronizacionDemo.ultima.id + 1, modo: 'incremental',
        estado: 'en_curso', paginas_total: 22, paginas_procesadas: 0, avance: 0,
        iniciada_en: ahora(), terminada_en: null, estancada: false };
    }
    return { ...sincronizacionDemo.ultima };
  }
  // R-ALB.1 — la URL pegada o el id: una encuesta.
  if (clave === 'POST /alchemer/resolver') {
    if (ajustesDemo.alchemerLento) return sinRespuesta();
    const id = idAlchemerDemo(cuerpo.texto);
    const a = ALCHEMER_DEMO.find((x) => x.id === id);
    if (!a) throw new ErrorDemo(`Alchemer respondió 404: no existe la encuesta ${id}.`, 409);
    return { id: a.id, titulo: a.titulo, estado: a.estado, preguntas: a.preguntas.length,
             parametro: 'pid', captura_parametro: a.captura, aviso: avisoAlchemerDemo(a.captura) };
  }
  // R-ALB.5 — sus enlaces, siempre a la vista.
  if (metodo === 'GET' && partes[0] === 'alchemer' && partes[1] === 'encuestas'
      && partes[3] === 'enlaces') {
    if (ajustesDemo.alchemerLento) return sinRespuesta();
    const a = ALCHEMER_DEMO.find((x) => x.id === partes[2]);
    return { items: a ? enlacesDemo(a) : [] };
  }
  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'alchemer'
      && partes[3] === 'enlace') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    const a = ALCHEMER_DEMO.find((x) => x.id === encuesta?.alchemer_id);
    if (!a) throw new ErrorDemo('Esta encuesta no está vinculada a Alchemer.', 409);
    const elegido = enlacesDemo(a).find((e) => e.id === String(cuerpo.enlace_id));
    if (!elegido) throw new ErrorDemo(`La encuesta ${a.id} de Alchemer no tiene ese enlace.`, 404);
    const nueva = elegido.url_con_parametro;
    const afectados = bd.mensajes.filter((m) => m.encuesta_id === encuesta.id
      && m.canal === 'whatsapp' && m.boton === 'url' && m.url_boton !== nueva);
    const avisos = afectados.length ? [{ motivo: 'mensajes_bloqueados_por_url',
      mensaje: `${afectados.length} mensaje(s) de WhatsApp —${afectados.map((m) => `«${m.nombre}»`)
        .join(', ')}— llevan a otra URL: van a quedar bloqueados al enviar hasta revisar sus `
        + 'plantillas.' }] : [];
    if (cuerpo.solo_revisar) {
      return { enlace: elegido, url_actual: encuesta.url_alchemer, url_nueva: nueva,
               cambia: nueva !== encuesta.url_alchemer, avisos };
    }
    encuesta.url_alchemer = nueva;
    encuesta.alchemer_enlace_id = elegido.id;
    return { ...encuestaCompleta(encuesta), avisos, enlace: elegido };
  }
  if (partes[0] === 'encuestas' && partes[2] === 'alchemer') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    if (metodo === 'POST' && partes.length === 3) {
      const id = cuerpo.alchemer_id || encuesta.alchemer_id;
      if (!id) throw new ErrorDemo('Esta encuesta no está vinculada a Alchemer: elegí una.', 400);
      return vincularAlchemerDemo(encuesta, id);
    }
    if (metodo === 'POST' && partes[3] === 'tematicas') {
      if (!encuesta.alchemer) {
        throw new ErrorDemo('Esta encuesta no tiene un cuestionario de Alchemer: vinculala primero.', 409);
      }
      return { estado: 'ok', aviso: null, proveedor: 'demo',
               preguntas_enviadas: encuesta.alchemer.preguntas.length,
               actuales: tematicasDeEncuesta(encuesta.id),
               propuesta: [{ nombre: 'consumo de bebidas', es_nueva: true,
                 preguntas_relacionadas: encuesta.alchemer.preguntas.slice(0, 1)
                   .map((p) => ({ codigo: p.codigo, texto: p.texto })) }] };
    }
  }

  /* R-AU.2 — agregar audiencia desde una consulta, y cómo se armó. */
  if (partes[0] === 'encuestas' && partes[2] === 'audiencia') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    if (metodo === 'GET' && partes[3] === 'trabajos') {
      const t = trabajosDeAudienciaDemo.find((x) => x.id === Number(partes[4]));
      if (!t) throw new ErrorDemo('No existe ese agregado.', 404);
      if (t.estado === 'encolado') t.estado = 'procesando';
      else if (t.estado === 'procesando') {
        Object.assign(t, { estado: 'terminado', terminado_en: ahora(), resultado: {
          encuesta_id: encuesta.id, ...sumarAudienciaDemo(encuesta, t.cuerpo, 'agregar_desde_consulta'),
          etiquetas: { ya_estaban: 'Ya estaban en la audiencia', en_lista_negra: 'En lista negra',
                       sin_consentimiento: 'Sin consentimiento de contacto',
                       no_encontrados: 'Ya no existen (se dieron de baja)' },
          ...conteosDeEncuesta(encuesta.id) } });
      }
      const { cuerpo: _c, ...visible } = t;
      return visible;
    }
    if (metodo === 'GET') {
      return { items: bd.pasosDeAudiencia.filter((p) => p.encuesta_id === encuesta.id)
        .map((p) => ({ ...p, descripcion: describirDefinicionDemo(p.definicion) })) };
    }
    if (encuesta.estado === 'cerrada') {
      throw new ErrorDemo('La encuesta está cerrada: no admite agregar audiencia.', 409,
                          { motivo: 'encuesta_cerrada' });
    }
    const pedidas = cuerpo.segmento_completo ? (cuerpo.resultado?.items || []).length
      : Number(cuerpo.cantidad) || (cuerpo.resultado?.items || []).length;
    if (pedidas > ajustesDemo.audienciaDiferidaDesde) {
      const t = { id: trabajosDeAudienciaDemo.length + 1, encuesta_id: encuesta.id,
                  estado: 'encolado', personas: pedidas, resultado: null, error: null,
                  creado_en: ahora(), terminado_en: null, cuerpo };
      trabajosDeAudienciaDemo.push(t);
      const { cuerpo: _c, ...visible } = t;
      return { encuesta_id: encuesta.id, diferido: true, trabajo: visible };
    }
    return {
      encuesta_id: encuesta.id,
      ...sumarAudienciaDemo(encuesta, cuerpo, 'agregar_desde_consulta'),
      etiquetas: { ya_estaban: 'Ya estaban en la audiencia', en_lista_negra: 'En lista negra',
                   sin_consentimiento: 'Sin consentimiento de contacto',
                   no_encontrados: 'Ya no existen (se dieron de baja)' },
      ...conteosDeEncuesta(encuesta.id),
    };
  }

  /* R-EU.5 — una encuesta independiente desde un resultado: la foto de ese
     resultado, sin la lista negra ni quien no consintió el contacto. */
  if (clave === 'POST /encuestas/desde-consulta') {
    const nombre = (cuerpo.nombre || '').trim();
    if (!nombre) throw new ErrorDemo('La encuesta necesita un nombre.', 400);
    if (!cuerpo.fecha_campo) throw new ErrorDemo('La encuesta necesita su fecha de campo: ubica sus respuestas en el tiempo y es '
      + 'lo que mira la consulta por historia de participación.', 400);
    const encuesta = crearEncuesta(null, nombre, cuerpo.fecha_campo, {
      origen: 'consulta',
      publico_objetivo: (cuerpo.publico_objetivo || '').trim() || null,
      descripcion: (cuerpo.descripcion || '').trim() || null,
      url_alchemer: (cuerpo.url_alchemer || '').trim() || null,
      clientes: clientesDemo(cuerpo.clientes),
    });
    const paso = sumarAudienciaDemo(encuesta, cuerpo, 'crear_desde_consulta');
    return {
      ...encuestaCompleta(encuesta),
      audiencia: {
        en_el_resultado: paso.en_la_seleccion, convocados: paso.agregadas,
        sin_consentimiento: paso.excluidas.sin_consentimiento,
        en_lista_negra: paso.excluidas.en_lista_negra,
        no_encontrados: paso.excluidas.no_encontrados, modo: paso.modo, semilla: paso.semilla,
      },
    };
  }

  if (metodo === 'GET' && partes[0] === 'encuestas' && partes.length === 2) {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    return encuestaCompleta(encuesta);
  }

  if (metodo === 'PATCH' && partes[0] === 'encuestas' && partes.length === 2) {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    if (cuerpo.estado) cambiarEstadoDemo(encuesta, cuerpo.estado);
    if ('url_alchemer' in cuerpo) {
      const url = String(cuerpo.url_alchemer || '').trim() || null;
      if (url && (!/^https?:\/\/\S+$/.test(url) || !url.endsWith('='))) {
        throw new ErrorDemo('La URL de Alchemer tiene que empezar con https:// y terminar en el '
          + 'parámetro que recibe al panelista (…?pid=).', 400);
      }
      encuesta.url_alchemer = url;
    }
    ['nombre', 'publico_objetivo', 'descripcion', 'fecha_campo'].forEach((campo) => {
      if (campo in cuerpo) encuesta[campo] = (cuerpo[campo] ?? '').toString().trim() || null;
    });
    if (!encuesta.nombre) throw new ErrorDemo('La encuesta necesita un nombre.', 400);
    if ('fecha_campo' in cuerpo && !encuesta.fecha_campo) {
      throw new ErrorDemo('La encuesta necesita su fecha de campo.', 400);
    }
    if (Array.isArray(cuerpo.clientes)) encuesta.clientes = clientesDemo(cuerpo.clientes);
    if (cuerpo.alchemer_id) {
      vincularAlchemerDemo(encuesta, cuerpo.alchemer_id, cuerpo.alchemer_enlace_id);
    }
    if (cuerpo.estado === 'en_campo' && encuesta.alchemer && !encuesta.alchemer.captura_parametro) {
      return { ...encuestaCompleta(encuesta), aviso_alchemer: encuesta.alchemer.aviso };
    }
    if ('url_alchemer' in cuerpo) {
      // R-CTL.1 — los mensajes de WhatsApp que ya no coinciden quedan bloqueados.
      const bloqueados = bd.mensajes.filter((m) => m.encuesta_id === encuesta.id
        && m.canal === 'whatsapp' && m.boton === 'url' && m.url_boton !== encuesta.url_alchemer);
      if (bloqueados.length) {
        return { ...encuestaCompleta(encuesta), avisos: [{
          motivo: 'mensajes_bloqueados_por_url',
          mensaje: `${bloqueados.length} mensaje(s) de WhatsApp —${bloqueados.map(
            (m) => `«${m.nombre}»`).join(', ')}— llevan a otra URL: van a quedar bloqueados `
            + 'al enviar hasta revisar sus plantillas.' }] };
      }
    }
    return encuestaCompleta(encuesta);
  }

  /* R-EU.1 — una carga nueva dentro de una encuesta: solo los datos del
     archivo; los del estudio ya están en la encuesta. */
  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'cargas') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    const [tipo, tipoOtro] = clasificacionDemo('tipo_datos_origen',
      cuerpo.tipo_datos_origen, cuerpo.tipo_datos_origen_otro);
    const [modo, modoOtro] = clasificacionDemo('modo_relevamiento',
      cuerpo.modo_relevamiento, cuerpo.modo_relevamiento_otro);
    const carga = {
      id: siguiente('carga'),
      nombre: (cuerpo.nombre || '').trim() || `${encuesta.nombre} — carga`,
      descripcion: (cuerpo.descripcion || '').trim() || null,
      encuesta_id: encuesta.id, ref_estudio: encuesta.ref_estudio,
      tipo_datos_origen: tipo, tipo_datos_origen_otro: tipoOtro,
      modo_relevamiento: modo, modo_relevamiento_otro: modoOtro,
      creado_en: ahora(), creado_por: 'demo',
      // D92 — provisoria hasta que se confirma la ingesta; la encuesta ya
      // existía y no se vuelve provisoria.
      provisoria: true,
    };
    bd.cargas.push(carga);
    return resumenCarga(carga);
  }

  if (metodo === 'PUT' && partes[0] === 'encuestas' && partes[2] === 'tematicas') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    bd.cargas.filter((c) => c.encuesta_id === encuesta.id)
      .forEach((c) => guardarTematicasDemo(c.id, cuerpo.tematicas));
    return { tematicas: tematicasDeEncuesta(encuesta.id) };
  }

  /* R-EU.9 — la vista previa sí; borrar, no: la demo no lo simula. */
  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'borrado') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    if (!cuerpo?.solo_revisar) throw new ErrorDemo('En el modo demo no se borran encuestas.', 400);
    const suyas = bd.cargas.filter((c) => c.encuesta_id === encuesta.id);
    const personas = new Set(bd.vinculos.filter((v) => suyas.some((c) => c.id === v.carga_id))
      .map((v) => v.id_persona));
    const cuestionario = bd.semantica.cuestionarios.find((c) => c.ref_estudio === encuesta.ref_estudio);
    const preguntas = new Set(bd.semantica.preguntas
      .filter((q) => q.cuestionario_id === cuestionario?.id).map((q) => q.id));
    return {
      encuesta: { id: encuesta.id, nombre: encuesta.nombre, tipo: encuesta.tipo,
                  estado: encuesta.estado, ref_estudio: encuesta.ref_estudio },
      respuestas_a_borrar: bd.semantica.respuestas.filter((r) => preguntas.has(r.pregunta_id)).length,
      unidades_que_se_borran: 0,
      participaciones_a_borrar: bd.participaciones.filter((p) => p.encuesta_id === encuesta.id).length,
      cargas_a_borrar: suyas.length,
      personas_con_tematicas_del_estudio: 0,
      personas_que_se_conservan: personas.size,
      irreversible: true, borrado_en_curso: null,
    };
  }

  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'convocatoria') {
    return convocar(Number(partes[1]), cuerpo);
  }

  if (metodo === 'GET' && partes[0] === 'encuestas' && partes[2] === 'participacion') {
    const envios = enviosPorPersonaDemo(Number(partes[1]));
    const todos = bd.participaciones
        .filter((p) => p.encuesta_id === Number(partes[1]))
        .map((p) => {
          const persona = bd.personas.find((x) => x.id_persona === p.id_persona);
          const convocado = p.convocado !== false;
          return {
            ...p,
            // Sin convocatoria no hay fecha de convocatoria (PEDIDO
            // encuestas sin convocatoria); la de la fila es cuándo llegó.
            convocado,
            convocado_en: convocado ? p.convocado_en : null,
            es_panelista: bd.membresias.some((m) => m.id_persona === p.id_persona
              && m.estado === 'activo'),
            registrado_en: p.convocado_en || p.respondio_en,
            nombre: persona?.nombre, email: persona?.email,
            id_en_origen: bd.alias.find((a) => a.id_persona === p.id_persona)?.id_en_origen,
            consiente_semantico: vigente(p.id_persona, 'uso_semantico'),
            mensajes: envios[p.id_persona] || [],
          };
        });
    // R-ENC.1 — de a 50, con búsqueda y filtros, en el «servidor».
    const si = (v) => (v === undefined || v === '' ? null : ['si', 'sí', '1', 'true'].includes(v));
    const texto = String(consulta.buscar || '').toLowerCase();
    const mensajeId = Number(consulta.mensaje_id || 0);
    // R-SEG.1 — por el estado del último envío; sin estados, «lo recibió».
    const estados = consulta.estado_mensaje
      ? String(consulta.estado_mensaje).split(',').map((e) => e.trim()).filter(Boolean) : null;
    if ((estados || consulta.recibio !== undefined) && !mensajeId) {
      throw new ErrorDemo('Para filtrar por estado del mensaje, elegí el mensaje.', 400);
    }
    (estados || []).forEach((e) => {
      if (!ESTADOS_DE_SEGUIMIENTO_DEMO[e]) throw new ErrorDemo(`Estado desconocido: ${e}.`, 400);
    });
    const recibio = consulta.recibio === undefined ? true : si(consulta.recibio);
    const cumpleMensaje = (p) => {
      if (!mensajeId) return true;
      const { estado } = estadoDeMensajeDemo(mensajeId, p.id_persona);
      return estados ? estados.includes(estado)
        : ['enviado', 'entregado', 'leido'].includes(estado) === recibio;
    };
    const filtrados = todos.filter((p) => (!texto || [p.nombre, p.email, p.id_persona,
      p.id_en_origen].some((v) => String(v || '').toLowerCase().includes(texto)))
      && (si(consulta.respondio) === null || p.respondio === si(consulta.respondio))
      && (si(consulta.convocado) === null || p.convocado === si(consulta.convocado))
      && cumpleMensaje(p))
      .map((p) => (mensajeId
        ? { ...p, estado_mensaje: estadoDeMensajeDemo(mensajeId, p.id_persona) } : p))
      .sort((a, b) => String(a.nombre || '').localeCompare(String(b.nombre || '')));
    const porPagina = Number(consulta.por_pagina) || 50;
    const pagina = Number(consulta.pagina) || 1;
    return {
      items: filtrados.slice((pagina - 1) * porPagina, pagina * porPagina),
      total: filtrados.length, pagina, por_pagina: porPagina,
      paginas: Math.max(1, Math.ceil(filtrados.length / porPagina)),
      conteos: conteosDeEncuesta(Number(partes[1])),
      estados_de_mensaje: ESTADOS_DE_SEGUIMIENTO_DEMO,
    };
  }

  if (metodo === 'GET' && partes[0] === 'encuestas' && partes[2] === 'muestra') {
    const encuestaId = Number(partes[1]);
    const conContacto = ['1', 'true'].includes(String(consulta.con_contacto || ''));
    const campos = conContacto
      ? ['id_persona', 'nombre', 'documento', 'email', 'celular', 'contacto',
         'sexo', 'localidad', 'tramo_etario']
      : ['id_persona'];
    const gente = bd.participaciones
      .filter((p) => p.encuesta_id === encuestaId)
      .map((p) => bd.personas.find((x) => x.id_persona === p.id_persona))
      .filter(Boolean);
    const lineas = [campos.join(',')];
    gente.forEach((p) => lineas.push(campos.map((c) => (
      c === 'tramo_etario' ? tramoEtario(p.fecha_nacimiento) : (p[c] ?? '')
    )).join(',')));
    const aviso = conContacto
      ? '# ATENCIÓN: este archivo contiene datos personales de panelistas.\n' : '';
    return {
      encuesta_id: encuestaId, personas: gente.length,
      csv: aviso + lineas.join('\n') + '\n',
      nombre_archivo: `muestra-${encuestaId}${conContacto ? '-CON-DATOS-PERSONALES' : ''}.csv`,
      contiene_datos_personales: conContacto,
      columnas: campos,
    };
  }

  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'ingesta') {
    return ingestar(Number(partes[1]), cuerpo);
  }

  /* R4.4 — preferencias de canal. */
  if (metodo === 'GET' && partes[0] === 'panelistas' && partes[2] === 'canales') {
    return { items: bd.canales.filter((c) => c.id_persona === partes[1]) };
  }
  if (partes[0] === 'panelistas' && partes[2] === 'canales' && partes.length === 4) {
    const idPersona = partes[1];
    const canal = partes[3];
    const persona = bd.personas.find((p) => p.id_persona === idPersona);
    if (!persona) throw new ErrorDemo('No existe la persona.', 404);
    const existente = bd.canales.find(
      (c) => c.id_persona === idPersona && c.canal === canal);

    if (metodo === 'PUT') {
      // R4.4 — WhatsApp exige celular en formato internacional válido: sin
      // número no hay a quién mandarle.
      if ((canal === 'whatsapp' || canal === 'sms')
          && !/^\+\d{8,15}$/.test(persona.celular || '')) {
        throw new ErrorDemo(
          `Para activar «${canal}» hace falta un celular en formato `
          + `internacional válido. El que tiene cargado es ${persona.celular}.`,
          409);
      }
      const preferencia = existente || {
        id_persona: idPersona, canal, otorgado_en: ahora(),
      };
      Object.assign(preferencia, {
        estado: 'activa', activa: true,
        version_texto: cuerpo.version_texto || null,
        origen: cuerpo.origen || 'edicion',
        otorgado_en: ahora(), revocado_en: null,
      });
      if (!existente) bd.canales.push(preferencia);
      return preferencia;
    }

    if (metodo === 'DELETE') {
      if (!existente) {
        throw new ErrorDemo(
          `La persona no tiene preferencia registrada para «${canal}».`, 404);
      }
      Object.assign(existente,
                    { estado: 'revocada', activa: false, revocado_en: ahora() });
      return existente;
    }
  }

  /* R4.5 — la sección «WhatsApp Flow» se unificó en los mensajes (D87): ya
     no hay `/whatsapp/plantillas`, `/encuestas/<id>/flow` ni
     `/encuestas/<id>/whatsapp`. */

  if (clave === 'GET /diagnostico/contacto') {
    return {
      verificacion: { proveedor_envio: 'ninguno', envia_de_verdad: false,
                      sal_configurada: false,
                      avisos: ['Sin proveedor de envío: el código vuelve en la '
                               + 'respuesta y la verificación no prueba nada. '
                               + 'La landing no se puede anunciar así.'] },
      desafio: { proveedor: 'ninguno', activo: false,
                 avisos: ['Sin desafío configurado: la landing no distingue un '
                          + 'envío automatizado de una persona.'] },
      whatsapp: { configurado: false, faltan: ['token', 'phone_number_id'],
                  avisos: ['Sin credenciales de WhatsApp: los mensajes por '
                           + 'WhatsApp (botón de URL o de Flow) no se pueden '
                           + 'armar ni enviar.'] },
    };
  }

  /* R3.14 — el catálogo de atributos demográficos. */
  if (clave === 'GET /atributos') {
    const conDatos = new Set();
    bd.personas.forEach((p) => {
      if (p.sexo) conDatos.add('sexo');
      if (p.localidad) conDatos.add('localidad');
      if (p.fecha_nacimiento) { conDatos.add('tramo_etario'); conDatos.add('edad'); }
      Object.keys(p.atributos || {}).forEach((k) => conDatos.add(k));
    });
    return {
      items: bd.atributos
        .filter((a) => (!['1', 'true'].includes(String(consulta.activos || '')) || a.activo))
        .map((a) => ({ ...a, tiene_datos: conDatos.has(a.clave) })),
    };
  }

  if (metodo === 'POST' && clave === 'POST /atributos') {
    const claveNueva = (cuerpo.clave || '').trim().toLowerCase();
    if (!claveNueva) throw new ErrorDemo('Falta la clave del atributo.', 400);
    if (bd.atributos.some((a) => a.clave === claveNueva)) {
      throw new ErrorDemo(`Ya existe un atributo con la clave «${claveNueva}».`, 409);
    }
    if (cuerpo.tipo === 'derivado') {
      throw new ErrorDemo(
        'Un atributo derivado se calcula a partir de otro dato de la persona, '
        + 'y ese cálculo vive en el esquema: no se puede definir desde la app.',
        400);
    }
    return crearAtributo({
      clave: claveNueva, etiqueta: cuerpo.etiqueta || claveNueva,
      tipo: cuerpo.tipo || 'categorico', descripcion: cuerpo.descripcion || null,
      es_especial: !!cuerpo.es_especial, categorias: cuerpo.categorias || [],
    });
  }

  if (partes[0] === 'atributos' && partes.length >= 2 && partes[1] !== 'auditoria') {
    const atributo = bd.atributos.find((a) => String(a.id) === partes[1]);
    if (!atributo) throw new ErrorDemo('No existe el atributo.', 404);

    if (metodo === 'PATCH' && partes.length === 2) {
      if ('activo' in cuerpo && Object.keys(cuerpo).length === 1) {
        if (!cuerpo.activo && atributo.del_nucleo) {
          throw new ErrorDemo(
            `«${atributo.clave}» es uno de los segmentadores sobre los que `
            + 'funcionan la composición, las cuotas y el muestreo: no se puede '
            + 'desactivar.', 409);
        }
        atributo.activo = !!cuerpo.activo;
        return atributo;
      }
      if (cuerpo.etiqueta) atributo.etiqueta = cuerpo.etiqueta;
      if ('descripcion' in cuerpo) atributo.descripcion = cuerpo.descripcion || null;
      if ('es_especial' in cuerpo) atributo.es_especial = !!cuerpo.es_especial;
      return atributo;
    }

    if (metodo === 'DELETE' && partes.length === 2) {
      if (atributo.del_nucleo) {
        throw new ErrorDemo(
          `«${atributo.clave}» es uno de los segmentadores del núcleo: no se `
          + 'elimina.', 409);
      }
      bd.atributos.splice(bd.atributos.indexOf(atributo), 1);
      return { id: atributo.id, clave: atributo.clave, estado: 'eliminado' };
    }

    if (metodo === 'POST' && partes[2] === 'categorias') {
      const claveCat = (cuerpo.clave || '').trim();
      if (atributo.categorias.some((c) => c.clave === claveCat)) {
        throw new ErrorDemo(`La categoría «${claveCat}» ya existe.`, 409);
      }
      const categoria = {
        id: siguiente('atributo') * 1000 + atributo.categorias.length,
        clave: claveCat, etiqueta: cuerpo.etiqueta || claveCat,
        orden: (atributo.categorias.length + 1) * 10, activo: true,
      };
      atributo.categorias.push(categoria);
      return categoria;
    }

    if (metodo === 'PATCH' && partes[2] === 'categorias') {
      const categoria = atributo.categorias.find((c) => String(c.id) === partes[3]);
      if (!categoria) throw new ErrorDemo('No existe la categoría.', 404);
      if (cuerpo.etiqueta) categoria.etiqueta = cuerpo.etiqueta;
      return categoria;
    }

    if (metodo === 'POST' && partes[2] === 'recalcular') {
      return { clave: atributo.clave, revisados: 0, recalculados: 0,
               sin_categoria: [] };
    }
  }

  if (metodo === 'GET' && partes[0] === 'panelistas' && partes[2] === 'atributos') {
    const persona = bd.personas.find((p) => p.id_persona === partes[1]);
    if (!persona) throw new ErrorDemo('No existe la persona.', 404);
    return { items: atributosDe(persona) };
  }

  /* R3.13 — cargas: incorporar individuos con sus respuestas, sin panel. */
  if (metodo === 'POST' && clave === 'POST /cargas') {
    const nombre = (cuerpo.nombre || '').trim();
    if (!nombre) throw new ErrorDemo('La carga necesita un nombre.', 400);
    if (!cuerpo.fecha_estudio) throw new ErrorDemo('La encuesta necesita su fecha de campo: ubica sus respuestas en el tiempo y es '
      + 'lo que mira la consulta por historia de participación.', 400);
    if (cuerpo.fecha_estudio && !/^\d{4}-\d{2}-\d{2}$/.test(cuerpo.fecha_estudio)) {
      throw new ErrorDemo('La fecha del estudio no es una fecha válida. Usá el formato AAAA-MM-DD.', 400);
    }
    const [tipo, tipoOtro] = clasificacionDemo('tipo_datos_origen',
      cuerpo.tipo_datos_origen, cuerpo.tipo_datos_origen_otro);
    const [modo, modoOtro] = clasificacionDemo('modo_relevamiento',
      cuerpo.modo_relevamiento, cuerpo.modo_relevamiento_otro);
    // R-EU.1 — una carga desde Panelistas crea su encuesta: independiente,
    // cerrada, con los datos del estudio (que viven en ella, R-EU.2).
    const encuesta = crearEncuesta(null, nombre, cuerpo.fecha_estudio || null, {
      estado: 'cerrada',
      publico_objetivo: (cuerpo.publico_objetivo || '').trim() || null,
      descripcion: (cuerpo.descripcion || '').trim() || null,
      clientes: clientesDemo(cuerpo.clientes),
    });
    encuesta.provisoria = true;
    const carga = {
      id: siguiente('carga'), nombre,
      descripcion: (cuerpo.descripcion || '').trim() || null,
      encuesta_id: encuesta.id, ref_estudio: encuesta.ref_estudio,
      tipo_datos_origen: tipo, tipo_datos_origen_otro: tipoOtro,
      modo_relevamiento: modo, modo_relevamiento_otro: modoOtro,
      creado_en: ahora(), creado_por: 'demo',
      // D92 — la carga y su encuesta automática nacen provisorias.
      provisoria: true,
    };
    bd.cargas.push(carga);
    return resumenCarga(carga);
  }

  if (metodo === 'GET' && camino === '/cargas') {
    // R-CAR.1 — por fecha del estudio, la más reciente primero; filtro por
    // temática y búsqueda por nombre, sin tildes ni mayúsculas.
    const fecha = (c) => c.fecha_estudio || c.creado_en.slice(0, 10);
    let items = [...bd.cargas].filter((c) => !c.provisoria)
      .sort((a, b) => fecha(b).localeCompare(fecha(a))).map(resumenCarga);
    const q = sinTildes(normalizarTematica(consulta.q || ''));
    if (q) items = items.filter((c) => sinTildes(normalizarTematica(c.nombre)).includes(q));
    if (consulta.tematica_id) {
      items = items.filter((c) => c.tematicas.some((t) => t.id === Number(consulta.tematica_id)));
    }
    if (consulta.encuesta_id) {
      items = items.filter((c) => c.encuesta_id === Number(consulta.encuesta_id));
    }
    return { items, opciones: OPCIONES_CARGA };
  }

  /* R-TEM.7 a R-TEM.14 — en el modo demo no hay Claude ni taxonomía
     guardada: las temáticas se muestran sin área, y proponer o reorganizar
     avisan que no están disponibles. */
  if (clave === 'GET /tematicas/taxonomia') {
    return {
      areas: [], arrancada: false,
      sin_area: [...bd.tematicas].sort((a, b) => a.nombre.localeCompare(b.nombre)).map((t) => ({
        id: t.id, nombre: t.nombre, es_especial: Boolean(t.es_especial),
        es_especial_propia: Boolean(t.es_especial),
        cargas: bd.cargaTematicas.filter((v) => v.tematica_id === t.id).length, personas: null,
      })),
    };
  }
  if (clave === 'GET /clientes') {
    const q = sinTildes((consulta.q || '').toLowerCase());
    return {
      items: bd.clientes.filter((c) => !q || sinTildes(c.nombre).includes(q)).map((c) => ({
        ...c, cargas: bd.encuestas.filter((k) => (k.clientes || []).includes(c.id)).length,
      })),
    };
  }
  if (clave === 'GET /tematicas/filtro') {
    const tematicasConCargas = bd.tematicas.filter((t) => !t.es_especial
      && bd.cargaTematicas.some((v) => v.tematica_id === t.id));
    return {
      areas: tematicasConCargas.length ? [{
        id: null, nombre: 'Sin área', es_especial: false, personas: null,
        tematicas: tematicasConCargas.map((t) => ({
          id: t.id, nombre: t.nombre, es_especial: false,
          personas: bd.vinculos.filter((v) => bd.cargaTematicas.some(
            (c) => c.tematica_id === t.id && c.carga_id === v.carga_id)).length,
        })),
      }] : [],
    };
  }
  if (clave === 'GET /tematicas/sin-personas' || clave === 'GET /tematicas/taxonomia/cambios') {
    return { items: [] };
  }
  if (partes[0] === 'tematicas' && partes[1] === 'taxonomia' && metodo !== 'GET') {
    throw new ErrorDemo('La taxonomía con Claude no está disponible en el modo demo.', 400);
  }

  if (clave === 'GET /tematicas') {
    return {
      items: [...bd.tematicas].sort((a, b) => a.nombre.localeCompare(b.nombre)).map((t) => ({
        id: t.id, nombre: t.nombre, es_especial: Boolean(t.es_especial),
        cargas: bd.cargaTematicas.filter((v) => v.tematica_id === t.id).length,
      })),
    };
  }

  if (partes[0] === 'cargas' && partes[2] === 'tematicas' && partes.length === 3
      && metodo === 'GET') {
    const carga = bd.cargas.find((c) => c.id === Number(partes[1]));
    if (!carga) throw new ErrorDemo('No existe la carga.', 404);
    const cuestionario = bd.semantica.cuestionarios.find((c) => c.ref_estudio === carga.ref_estudio);
    return {
      tematicas: tematicasDe(carga.id),
      preguntas: bd.semantica.preguntas.filter((q) => q.cuestionario_id === cuestionario?.id)
        .map((q) => ({ codigo: q.codigo, texto: q.texto })),
    };
  }

  if (partes[0] === 'cargas' && partes[2] === 'tematicas' && partes.length === 3
      && metodo === 'PUT') {
    if (!bd.cargas.some((c) => c.id === Number(partes[1]))) throw new ErrorDemo('No existe la carga.', 404);
    return { tematicas: guardarTematicasDemo(Number(partes[1]), cuerpo.tematicas) };
  }

  /* R-TEM.5 — en el modo demo no hay Claude: la «propuesta» sale de las
     preguntas guardadas de la carga con una regla a la vista, solo para
     poder recorrer la pantalla. */
  if (metodo === 'POST' && partes[0] === 'cargas' && partes[2] === 'tematicas'
      && partes[3] === 'propuesta') {
    const carga = bd.cargas.find((c) => c.id === Number(partes[1]));
    if (!carga) throw new ErrorDemo('No existe la carga.', 404);
    const cuestionario = bd.semantica.cuestionarios.find((c) => c.ref_estudio === carga.ref_estudio);
    const preguntas = bd.semantica.preguntas.filter((q) => q.cuestionario_id === cuestionario?.id);
    if (!preguntas.length) {
      return { estado: 'sin_preguntas', aviso: 'No hay preguntas que analizar.', propuesta: [],
               preguntas_enviadas: 0, actuales: tematicasDe(carga.id) };
    }
    const nombres = ['elección de marca', 'motivos de compra', 'lealtad a la marca'];
    return {
      estado: 'ok', aviso: null, preguntas_enviadas: preguntas.length, proveedor: 'demo',
      actuales: tematicasDe(carga.id),
      propuesta: nombres.map((nombre, i) => ({
        nombre, es_nueva: !bd.tematicas.some((t) => t.nombre === nombre),
        preguntas_relacionadas: [preguntas[i % preguntas.length]]
          .map((q) => ({ codigo: q.codigo, texto: q.texto })),
      })),
    };
  }

  if (metodo === 'GET' && partes[0] === 'cargas' && partes[2] === 'reutilizados') {
    const cargaId = Number(partes[1]);
    if (!bd.cargas.some((c) => c.id === cargaId)) throw new ErrorDemo('No existe la carga.', 404);
    return reutilizadosDemo(cargaId);
  }

  if (partes[0] === 'cargas' && partes.length === 2 && ['GET', 'PATCH'].includes(metodo)) {
    const carga = bd.cargas.find((c) => c.id === Number(partes[1]));
    if (!carga) throw new ErrorDemo('No existe la carga.', 404);
    if (metodo === 'PATCH') {
      ['nombre', 'descripcion'].forEach((campo) => {
        if (campo in cuerpo) carga[campo] = (cuerpo[campo] ?? '').toString().trim() || null;
      });
      // R-EU.2 — los datos del estudio se guardan en la encuesta.
      const encuesta = bd.encuestas.find((e) => e.id === carga.encuesta_id);
      if (encuesta) {
        if ('fecha_estudio' in cuerpo) encuesta.fecha_campo = cuerpo.fecha_estudio || null;
        if ('publico_objetivo' in cuerpo) {
          encuesta.publico_objetivo = (cuerpo.publico_objetivo || '').trim() || null;
        }
        if (Array.isArray(cuerpo.clientes)) encuesta.clientes = clientesDemo(cuerpo.clientes);
      }
      if (!carga.nombre) throw new ErrorDemo('La carga necesita un nombre.', 400);
      Object.keys(OPCIONES_CARGA).forEach((campo) => {
        if (campo in cuerpo) {
          [carga[campo], carga[`${campo}_otro`]] = clasificacionDemo(
            campo, cuerpo[campo], cuerpo[`${campo}_otro`]);
        }
      });
    }
    return resumenCarga(carga);
  }

  // D78 — borrar una carga: la vista previa, en chico (creadas sin otro
  // vínculo se van; el resto se conserva). Borrar de verdad no: la demo no
  // guarda nada que valga la pena perder, pero tampoco lo simula.
  if (metodo === 'POST' && partes[0] === 'cargas' && partes[2] === 'borrado') {
    const carga = bd.cargas.find((c) => c.id === Number(partes[1]));
    if (!carga) throw new ErrorDemo('No existe la carga.', 404);
    if (!cuerpo?.solo_revisar) {
      throw new ErrorDemo('En el modo demo no se borran cargas.', 400);
    }
    const suyos = bd.vinculos.filter((v) => v.carga_id === carga.id);
    const conOtra = (v) => bd.vinculos.some(
      (o) => o.id_persona === v.id_persona && o.carga_id !== carga.id);
    const seVan = suyos.filter((v) => v.origen === 'creada' && !conOtra(v)).length;
    const reutilizadas = suyos.filter((v) => v.origen !== 'creada').length;
    const encuesta = bd.encuestas.find((e) => e.id === carga.encuesta_id);
    const suyas = new Set(suyos.map((v) => v.id_persona));
    const enOtraCarga = (id) => bd.vinculos.some((o) => o.id_persona === id
      && o.carga_id !== carga.id
      && bd.cargas.find((c) => c.id === o.carga_id)?.encuesta_id === carga.encuesta_id);
    const participaciones = bd.participaciones.filter((p) => p.encuesta_id === carga.encuesta_id
      && suyas.has(p.id_persona) && !enOtraCarga(p.id_persona));
    // R-EU.10 — dar de baja a las creadas es una opción.
    const darDeBaja = Boolean(cuerpo.dar_de_baja_creadas);
    return {
      carga: { id: carga.id, nombre: carga.nombre, ref_estudio: carga.ref_estudio,
               encuesta_id: carga.encuesta_id, encuesta: encuesta?.nombre ?? null },
      unica_de_su_encuesta: bd.cargas.filter((c) => c.encuesta_id === carga.encuesta_id).length <= 1,
      participaciones: {
        vuelven_a_no_respondio: participaciones.filter((p) => p.convocado !== false).length,
        se_borran: participaciones.filter((p) => p.convocado === false).length,
      },
      personas: suyos.length, se_pueden_dar_de_baja: seVan,
      se_dan_de_baja: darDeBaja ? seVan : 0,
      se_conservan: suyos.length - (darDeBaja ? seVan : 0),
      conservadas_por_motivo: [
        ...(reutilizadas ? [{ motivo: 'reutilizada', etiqueta: 'ya existía: la carga la reutilizó', personas: reutilizadas }] : []),
        ...(suyos.length - seVan - reutilizadas
          ? [{ motivo: 'otra_carga', etiqueta: 'también vino en otra carga', personas: suyos.length - seVan - reutilizadas }] : []),
      ],
      respuestas_a_borrar: suyos.length, unidades_que_se_borran: 0,
      // R-HIS.3 — en el doble no hay historial por carga: nada vuelve.
      respuestas_que_vuelven: 0,
      resumen_respuestas: `0 respuesta(s) vuelven al valor de una carga anterior · ${
        suyos.length} se eliminan porque solo estaban en esta carga`,
      irreversible: true, borrado_en_curso: null,
    };
  }

  if (metodo === 'POST' && partes[0] === 'cargas' && partes[2] === 'ingesta') {
    // R-WA.6 — el «.sav» de WhatsApp de la demo trae sus filas adentro.
    const sav = savDemo(cuerpo.archivo_base64);
    const salida = ingestarCarga(Number(partes[1]), sav ? { ...cuerpo, filas: sav.filas } : cuerpo);
    // D92 — confirmar la ingesta deja de hacer provisorias a la carga y a su
    // encuesta automática.
    const carga = bd.cargas.find((c) => c.id === Number(partes[1]));
    if (carga) {
      carga.provisoria = false;
      const encuesta = bd.encuestas.find((e) => e.id === carga.encuesta_id);
      if (encuesta) encuesta.provisoria = false;
    }
    return salida;
  }

  /* D92 · R-CAN-C.2 — cancelar antes de confirmar borra la carga provisoria
     y su encuesta automática. Seguro de repetir. */
  if (metodo === 'POST' && partes[0] === 'cargas' && partes[2] === 'cancelar') {
    const cargaId = Number(partes[1]);
    const carga = bd.cargas.find((c) => c.id === cargaId);
    if (!carga) return { carga_id: cargaId, borrada: false, motivo: 'no_existe', encuesta_borrada: false };
    if (!carga.provisoria) return { carga_id: cargaId, borrada: false, motivo: 'confirmada', encuesta_borrada: false };
    bd.cargas = bd.cargas.filter((c) => c !== carga);
    const encuesta = bd.encuestas.find((e) => e.id === carga.encuesta_id);
    const encuestaBorrada = Boolean(encuesta?.provisoria
      && !bd.cargas.some((c) => c.encuesta_id === encuesta.id));
    if (encuestaBorrada) bd.encuestas = bd.encuestas.filter((e) => e !== encuesta);
    return { carga_id: cargaId, borrada: true, motivo: null, encuesta_borrada: encuestaBorrada };
  }

  /* R-CAN.2 (D88) — los canales aceptados de la gente de una carga. */
  if (partes[0] === 'cargas' && partes[2] === 'canales') {
    const carga = bd.cargas.find((c) => c.id === Number(partes[1]));
    if (!carga) throw new ErrorDemo('No existe la carga.', 404);
    if (metodo === 'GET') {
      return {
        historial: bd.registrosDeCanales.filter((r) => r.carga_id === carga.id).reverse(),
        textos: bd.textosConsentimiento.filter((t) => t.activo
          && t.finalidad === 'contacto_participacion'),
        canales: CANALES_DE_CARGA_DEMO, motivos: MOTIVOS_DE_CANALES_DEMO,
      };
    }
    return registrarCanalesDemo(carga, cuerpo.canales || {}, Boolean(cuerpo.solo_revisar));
  }

  if (metodo === 'GET' && partes[0] === 'encuestas' && partes[2] === 'cruce') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    const cuestionario = bd.semantica.cuestionarios.find((c) => c.ref_estudio === encuesta.ref_estudio);
    const preguntasDe = bd.semantica.preguntas.filter((q) => q.cuestionario_id === cuestionario?.id);
    const idsPregunta = new Set(preguntasDe.map((q) => q.id));
    const respuestas = bd.semantica.respuestas.filter((r) => idsPregunta.has(r.pregunta_id));
    const convocados = bd.participaciones.filter((p) => p.encuesta_id === encuesta.id).length;
    return {
      encuesta_id: encuesta.id, ref_estudio: encuesta.ref_estudio,
      boveda: { convocados },
      semantica: {
        ref_estudio: encuesta.ref_estudio, nombre: cuestionario?.nombre || null,
        preguntas: preguntasDe.length, respuestas: respuestas.length,
        individuos: new Set(respuestas.map((r) => r.individuo_id)).size,
      },
      cruce_ok: true,
    };
  }

  if (metodo === 'POST' && partes[0] === 'consentimientos' && partes[2] === 'retiro') {
    const idPersona = partes[1];
    const finalidad = cuerpo.finalidad || 'todas';
    bd.consentimientos
      .filter((c) => c.id_persona === idPersona && c.estado === 'vigente'
        && (finalidad === 'todas' || c.finalidad === finalidad))
      .forEach((c) => { c.estado = 'retirado'; c.retirado_en = ahora(); });

    let bajas = 0;
    if (finalidad === 'todas' || finalidad === 'contacto_participacion') {
      bd.membresias.filter((m) => m.id_persona === idPersona && m.estado === 'activo')
        .forEach((m) => { m.estado = 'baja'; m.fecha_baja = ahora(); bajas++; });
    }
    let borradasSemantica = 0;
    if (finalidad === 'todas' || finalidad === 'uso_semantico') {
      const individuo = bd.semantica.individuos.find((i) => i.id_persona === idPersona);
      if (individuo) {
        borradasSemantica = bd.semantica.respuestas.filter((r) => r.individuo_id === individuo.id).length;
        bd.semantica.respuestas = bd.semantica.respuestas.filter((r) => r.individuo_id !== individuo.id);
        bd.semantica.individuos = bd.semantica.individuos.filter((i) => i.id_persona !== idPersona);
      }
    }
    let piiBorrada = false;
    if (finalidad === 'todas') {
      bd.personas = bd.personas.filter((p) => p.id_persona !== idPersona);
      bd.alias = bd.alias.filter((a) => a.id_persona !== idPersona);
      bd.membresias = bd.membresias.filter((m) => m.id_persona !== idPersona);
      bd.consentimientos = bd.consentimientos.filter((c) => c.id_persona !== idPersona);
      bd.participaciones = bd.participaciones.filter((p) => p.id_persona !== idPersona);
      bd.borradas.push({
        id_persona: idPersona, motivo: 'retiro_consentimiento', finalidad,
        borrado_local_en: ahora(), borrado_semantica_en: ahora(), semantica_error: null,
      });
      piiBorrada = true;
    }
    return {
      id_persona: idPersona, finalidad_retirada: finalidad,
      membresias_dadas_de_baja: bajas, pii_borrada: piiBorrada,
      semantica: { estado: 'ok', respuestas_borradas: borradasSemantica },
    };
  }

  if (metodo === 'POST' && partes[0] === 'consentimientos' && partes.length === 2) {
    return otorgar(partes[1], cuerpo.finalidad, cuerpo.version_texto);
  }

  if (clave === 'GET /cumplimiento/pendientes') {
    return { items: bd.borradas.filter((b) => !b.borrado_semantica_en) };
  }
  if (clave === 'POST /cumplimiento/reintentar') return { resultados: [] };

  /* R5.3 — el tablero de bajas sin confirmar. En el demo está vacío: el
     segundo consumidor entra al registro inactivo y no recibe pendientes
     hasta el día que salga a producción, así que «nadie debe nada» es
     justamente el estado que corresponde mostrar. */
  if (clave === 'GET /cumplimiento/borrados') {
    return { items: [], mas_vieja_dias: 0 };
  }
  /* D92 · R-CAN-C.3 — la limpieza de cargas provisorias abandonadas. */
  if (clave === 'GET /cumplimiento/provisorias') {
    const provisorias = bd.cargas.filter((c) => c.provisoria);
    const viejas = provisorias.filter((c) => Date.now() - new Date(c.creado_en).getTime() > 864e5);
    return { items: [...bd.limpiezas].reverse(), provisorias: provisorias.length,
             abandonadas: viejas.length, horas: 24 };
  }
  if (clave === 'POST /cumplimiento/provisorias/limpieza') return limpiarProvisoriasDemo('manual');
  if (clave === 'GET /auditoria/pii') return { limpio: true, hallazgos: [] };

  /* El demo no tiene esquema que verificar: se responde «al día» para que la
     pantalla de Cumplimiento se pueda recorrer entera. */
  if (clave === 'GET /diagnostico/esquema') {
    const migraciones = {
      boveda: ['0001_init.sql', '0002_revision_alta.sql', '0003_baja_persona.sql', '0004_fase2.sql'],
      semantica: ['0001_init.sql', '0002_vista_procedencia.sql', '0003_hash_texto.sql'],
    };
    const armar = (archivos) => ({
      completo: true, faltantes: [],
      migraciones: archivos.map((m) => ({
        migracion: m, aplicada: true, objetos: [], faltantes: [],
      })),
    });
    return {
      completo: true, como_aplicar: [],
      boveda: armar(migraciones.boveda),
      semantica: armar(migraciones.semantica),
    };
  }

  /* ══════════════════════════════════════════════════════════════
     Fase 2
     ══════════════════════════════════════════════════════════════ */

  if (clave === 'POST /consultas/composicion') {
    // D106 — para probar la espera de la pantalla: una composición lenta.
    if (ajustesDemo.composicionLentaMs) {
      await new Promise((r) => setTimeout(r, ajustesDemo.composicionLentaMs));
    }
    return composicionDeConsultaDemo(cuerpo || {});
  }

  if (clave === 'POST /consultas') {
    // R-LN.2 — marcados, no ocultos (la demo es admin: ve el motivo).
    const salida = correrConsulta(cuerpo);
    (salida.items || []).forEach((i) => { i.lista_negra = listaNegraDe(i.id_persona); });
    // D106 — la demográfica guarda su segmento con la ejecución: la
    // composición lo lee por `ejecucion_id` en lugar de recalcularlo.
    if (salida.tipo === 'demografica' && salida.diagnostico) {
      const ejecucionId = uuid();
      const todo = correrConsulta({ ...cuerpo, semilla: salida.seleccion.semilla,
                                    limite: 100000, pagina: 1 });
      segmentosDemo.set(ejecucionId, todo.items.map((i) => i.id_persona));
      salida.diagnostico.ejecucion_id = ejecucionId;
      salida.segmento_guardado = { guardado: true, vigencia_minutos: 120 };
    }
    return salida;
  }

  /* R-LN — agregar, sacar, historial y la sección. */
  if (partes[0] === 'panelistas' && partes[2] === 'lista-negra') {
    const idPersona = partes[1];
    if (!bd.personas.some((p) => p.id_persona === idPersona)) {
      throw new ErrorDemo('No existe la persona.', 404);
    }
    if (metodo === 'GET') {
      return { items: bd.listaNegra.filter((e) => e.id_persona === idPersona)
        .sort((a, b) => b.agregado_en.localeCompare(a.agregado_en)).map(entradaDemo) };
    }
    const texto = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    if (partes[3] === 'remocion') {
      const activa = bd.listaNegra.find((e) => e.id_persona === idPersona && !e.removido_en);
      if (!activa) throw new ErrorDemo('La persona no está en la lista negra.', 409);
      if (texto(cuerpo.motivo).length < 5) {
        throw new ErrorDemo('Falta el motivo para sacarla: describí los hechos en una frase.', 400);
      }
      Object.assign(activa, { removido_en: ahora(), removido_por: 'demo@equipos.com.uy',
        motivo_remocion: texto(cuerpo.motivo) });
      return entradaDemo(activa);
    }
    if (!CATEGORIAS_LISTA_NEGRA[cuerpo.categoria]) {
      throw new ErrorDemo('Elegí la categoría del motivo.', 400);
    }
    if (texto(cuerpo.detalle).length < 5) {
      throw new ErrorDemo('Falta el detalle del motivo: describí los hechos en una frase '
        + '(por ejemplo, «respondió en 40 segundos un cuestionario de 15 minutos»).', 400);
    }
    if (listaNegraDe(idPersona)) throw new ErrorDemo('La persona ya está en la lista negra.', 409);
    // Las invitaciones pendientes se cancelan.
    const canceladas = bd.participaciones.filter((p) => p.id_persona === idPersona
      && p.origen === 'convocatoria' && !p.respondio
      && bd.encuestas.find((e) => e.id === p.encuesta_id)?.estado !== 'cerrada');
    bd.participaciones = bd.participaciones.filter((p) => !canceladas.includes(p));
    const entrada = {
      id: bd.listaNegra.length + 1, id_persona: idPersona, categoria: cuerpo.categoria,
      detalle: texto(cuerpo.detalle), agregado_por: 'demo@equipos.com.uy', agregado_en: ahora(),
      invitaciones_canceladas: canceladas.map((p) => ({ encuesta_id: p.encuesta_id,
        encuesta: bd.encuestas.find((e) => e.id === p.encuesta_id)?.nombre,
        convocado_en: p.convocado_en })),
      removido_por: null, removido_en: null, motivo_remocion: null,
    };
    bd.listaNegra.push(entrada);
    return entradaDemo(entrada);
  }
  if (clave === 'GET /lista-negra') {
    const q = (consulta.q || '').toLowerCase();
    let items = bd.listaNegra.filter((e) => consulta.removidas || !e.removido_en).map((e) => {
      const persona = bd.personas.find((p) => p.id_persona === e.id_persona) || {};
      return { ...entradaDemo(e), nombre: persona.nombre, documento: persona.documento,
        entradas: bd.listaNegra.filter((o) => o.id_persona === e.id_persona).length };
    }).filter((e) => !q || [e.nombre, e.documento].some((v) => (v || '').toLowerCase().includes(q)))
      .sort((a, b) => b.agregado_en.localeCompare(a.agregado_en));
    const desde = Number(consulta.desde || 0);
    const limite = Number(consulta.limite || 50);
    const total = items.length;
    items = items.slice(desde, desde + limite);
    return { total, limite, desde, items,
      categorias: Object.entries(CATEGORIAS_LISTA_NEGRA).map(([clave, etiqueta]) => ({ clave, etiqueta })) };
  }

  if (clave === 'GET /consultas/guardadas') {
    const panelId = consulta.panel_id ? Number(consulta.panel_id) : null;
    return { items: bd.guardadas.filter((g) => !panelId || g.panel_id === panelId) };
  }

  if (clave === 'POST /consultas/guardadas') {
    const nombre = (cuerpo.nombre || '').trim();
    if (!nombre) throw new ErrorDemo('La consulta guardada necesita un nombre.', 400);
    const definicion = cuerpo.definicion || cuerpo;
    if (!(definicion.criterios || []).length) {
      throw new ErrorDemo('La consulta necesita al menos un criterio.', 400);
    }
    const existente = bd.guardadas.find((g) => g.nombre === nombre);
    if (existente) {
      Object.assign(existente, {
        definicion, descripcion: cuerpo.descripcion || null,
        actualizado_por: 'demo', actualizado_en: ahora(),
      });
      return existente;
    }
    const fila = {
      id: siguiente('guardada'), nombre, descripcion: cuerpo.descripcion || null,
      definicion, panel_id: definicion.panel_id || null,
      creado_por: 'demo', creado_en: ahora(),
      actualizado_por: null, actualizado_en: null,
    };
    bd.guardadas.push(fila);
    return fila;
  }

  if (metodo === 'GET' && partes[0] === 'consultas' && partes[1] === 'guardadas') {
    const fila = bd.guardadas.find((g) => g.id === Number(partes[2]));
    if (!fila) throw new ErrorDemo('No existe la consulta guardada.', 404);
    return fila;
  }

  if (metodo === 'DELETE' && partes[0] === 'consultas' && partes[1] === 'guardadas') {
    const antes = bd.guardadas.length;
    bd.guardadas = bd.guardadas.filter((g) => g.id !== Number(partes[2]));
    if (bd.guardadas.length === antes) {
      throw new ErrorDemo('No existe la consulta guardada.', 404);
    }
    return { id: Number(partes[2]), estado: 'borrada' };
  }

  if (clave === 'POST /reidentificacion') {
    const ids = cuerpo.ids_persona || [];
    if (!ids.length) throw new ErrorDemo('Hace falta al menos un id_persona.', 400);
    const items = ids
      .map((id) => bd.personas.find((p) => p.id_persona === id))
      .filter(Boolean)
      .map((p) => ({
        id_persona: p.id_persona, nombre: p.nombre, documento: p.documento,
        email: p.email, celular: p.celular, contacto: p.contacto,
        sexo: p.sexo, localidad: p.localidad,
        tramo_etario: tramoEtario(p.fecha_nacimiento),
        consiente_contacto: vigente(p.id_persona, 'contacto_participacion'),
        consiente_semantico: vigente(p.id_persona, 'uso_semantico'),
      }));
    items.forEach((p) => bd.reidentificaciones.push({
      id: siguiente('reident'), id_persona: p.id_persona,
      actor_uid: 'demo', actor_email: 'demo@equipos.com.uy',
      motivo: cuerpo.motivo || 'consulta', contexto: { ruta: 'POST /reidentificacion' },
      creado_en: ahora(),
    }));
    return {
      total: items.length, items,
      no_encontrados: ids.filter((id) => !items.some((p) => p.id_persona === id)),
    };
  }

  if (clave === 'GET /reidentificacion') {
    if (!consulta.eventos) return { items: [...bd.reidentificaciones].reverse() };
    // R-AUD.1 — por evento: mismas filas de una misma llamada. Las etiquetas
    // son las de `motivo_reidentificacion` (boveda/0020).
    const ETIQUETAS = {
      ficha: 'Se abrió la ficha de un panelista',
      consulta: 'Se resolvió un resultado de consulta',
      convocatoria: 'Se armó una convocatoria',
      exportacion: 'Se bajó un archivo con datos personales',
      cumplimiento: 'Atención de un pedido de baja o de acceso',
      respuestas_panelista: 'Se vieron las respuestas de un panelista',
    };
    const eventos = new Map();
    bd.reidentificaciones.forEach((r) => {
      const llave = [r.actor_email, r.motivo, JSON.stringify(r.contexto), r.creado_en].join('|');
      if (!eventos.has(llave)) {
        eventos.set(llave, { evento_id: r.id, actor_uid: r.actor_uid || 'demo',
          actor_email: r.actor_email, motivo: r.motivo,
          motivo_etiqueta: ETIQUETAS[r.motivo] || r.motivo,
          contexto: r.contexto, creado_en: r.creado_en, personas: 0, ids_persona: [] });
      }
      const e = eventos.get(llave);
      e.personas += 1;
      e.ids_persona.push(r.id_persona);
    });
    let items = [...eventos.values()].reverse();
    if (consulta.actor) items = items.filter((e) => (e.actor_email || '').includes(consulta.actor));
    if (consulta.panelista) {
      const q = consulta.panelista;
      const ids = bd.personas.filter((p) => [p.id_persona, p.documento, p.email].includes(q))
        .map((p) => p.id_persona);
      items = items.filter((e) => e.ids_persona.some((id) => ids.includes(id) || id === q));
    }
    if (consulta.desde) items = items.filter((e) => e.creado_en.slice(0, 10) >= consulta.desde);
    if (consulta.hasta) items = items.filter((e) => e.creado_en.slice(0, 10) <= consulta.hasta);
    const desde = Number(consulta.desde_fila || 0);
    const limite = Number(consulta.limite || 50);
    return { total: items.length, items: items.slice(desde, desde + limite) };
  }

  if (metodo === 'GET' && partes[0] === 'paneles' && partes[2] === 'composicion') {
    return composicionDemo(Number(partes[1]), consulta);
  }

  /* R-ORG.2 — la composición de un ámbito. */
  if (clave === 'GET /composicion') return composicionDeAmbitoDemo(consulta);
  if (camino === '/composicion/todos/objetivo') {
    return responder(metodo, '/paneles/todos/objetivo', cuerpo, consulta);
  }

  if (metodo === 'GET' && partes[0] === 'paneles' && partes[2] === 'objetivo') {
    return objetivoDemo(Number(partes[1]));
  }

  if (metodo === 'PUT' && partes[0] === 'paneles' && partes[2] === 'objetivo') {
    // R-ORG.3 — «todos» es el universo de la bóveda entera; va aparte.
    const panelId = partes[1] === 'todos' ? 'todos' : Number(partes[1]);
    const objetivos = cuerpo.objetivos || cuerpo.items || [];
    if (!objetivos.length) throw new ErrorDemo('No hay objetivos para cargar.', 400);
    const porDimension = {};
    objetivos.forEach((o) => {
      const proporcion = Number(o.proporcion ?? o.proporcion_objetivo);
      if (!(proporcion >= 0 && proporcion <= 1)) {
        throw new ErrorDemo(
          `La proporción de ${o.dimension}/${o.categoria} tiene que estar entre 0 y 1. `
          + 'Si viene en porcentaje, dividila por 100.', 400);
      }
      porDimension[o.dimension] = (porDimension[o.dimension] || 0) + proporcion;
    });
    for (const [dimension, suma] of Object.entries(porDimension)) {
      if (Math.abs(suma - 1) > 0.005) {
        throw new ErrorDemo(
          `Las proporciones de «${dimension}» suman ${suma.toFixed(4)} y tienen que `
          + 'sumar 1. Un universo de referencia incompleto haría que todas las brechas '
          + 'de esa dimensión estén mal.', 400,
          { dimension, suma: Number(suma.toFixed(6)) });
      }
    }
    const dimensiones = new Set(objetivos.map((o) => o.dimension));
    bd.objetivos = bd.objetivos.filter(
      (o) => o.panel_id !== panelId || !dimensiones.has(o.dimension));
    objetivos.forEach((o) => bd.objetivos.push({
      panel_id: panelId, dimension: o.dimension, categoria: String(o.categoria).trim(),
      proporcion_objetivo: Number(o.proporcion ?? o.proporcion_objetivo),
    }));
    return objetivoDemo(panelId);
  }

  if (metodo === 'DELETE' && partes[0] === 'paneles' && partes[2] === 'objetivo') {
    const panelId = partes[1] === 'todos' ? 'todos' : Number(partes[1]);
    const dimension = consulta.dimension;
    const antes = bd.objetivos.length;
    bd.objetivos = bd.objetivos.filter(
      (o) => o.panel_id !== panelId || (dimension && o.dimension !== dimension));
    return { panel_id: panelId, dimension: dimension || null, borradas: antes - bd.objetivos.length };
  }

  if (metodo === 'GET' && partes[0] === 'paneles' && partes[2] === 'participacion') {
    return tableroDemo(Number(partes[1]));
  }

  if (clave === 'GET /participacion/olas') {
    const panelId = consulta.panel_id ? Number(consulta.panel_id) : null;
    return { items: olasDemo(panelId) };
  }

  if (clave === 'GET /usuarios') {
    return {
      total: bd.usuarios.length,
      roles: ROLES_APP,
      items: [...bd.usuarios]
        .sort((a, b) => (a.nombre || '').localeCompare(b.nombre || ''))
        .map((u) => ({
          ...u, estado: u.activo ? 'activo' : 'desactivado',
          rol_valido: ROLES_APP.includes(u.rol),
        })),
    };
  }

  if (clave === 'POST /usuarios') {
    const email = (cuerpo.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) throw new ErrorDemo(`Email inválido: ${email}`, 400);
    const rol = (cuerpo.rol || '').trim().toLowerCase();
    if (!ROLES_APP.includes(rol)) {
      throw new ErrorDemo(`Rol desconocido: ${rol}.`, 400, { roles_validos: ROLES_APP });
    }
    const existente = bd.usuarios.find((u) => u.email === email);
    const rolAnterior = existente?.rol || null;
    let usuario = existente;
    let acceso = null;
    if (!usuario) {
      usuario = { uid: `uid-demo-${bd.usuarios.length + 1}`, email, activo: true };
      bd.usuarios.push(usuario);
      acceso = accesoDemo(email, 'alta');
    }
    usuario.nombre = (cuerpo.nombre || '').trim() || usuario.nombre || email;
    usuario.rol = rol;
    usuario.activo = true;
    const accion = acceso ? 'alta' : (rolAnterior !== rol ? 'cambio_rol' : 'actualizacion');
    auditarUsuario(accion, usuario, rolAnterior, rol);
    return {
      uid: usuario.uid, estado: acceso ? 'creado' : 'existente',
      usuario: { ...usuario, estado: 'activo', rol_valido: true },
      acceso,
    };
  }

  if (metodo === 'PATCH' && partes[0] === 'usuarios') {
    const usuario = bd.usuarios.find((u) => u.uid === partes[1]);
    if (!usuario) throw new ErrorDemo(`No hay ficha de usuario para ${partes[1]}.`, 404);
    const esUnoMismo = usuario.uid === 'demo';
    const rolAnterior = usuario.rol;
    const cambios = {};

    if (cuerpo.rol != null && cuerpo.rol !== usuario.rol) {
      if (!ROLES_APP.includes(cuerpo.rol)) {
        throw new ErrorDemo(`Rol desconocido: ${cuerpo.rol}.`, 400, { roles_validos: ROLES_APP });
      }
      if (esUnoMismo && usuario.rol === 'admin') {
        throw new ErrorDemo(
          'No podés sacarte tu propio rol de administrador. Si el último admin se '
          + 'degrada, no queda nadie que pueda dar de alta a nadie.', 403);
      }
      cambios.rol = cuerpo.rol;
    }
    if (cuerpo.activo != null && !!cuerpo.activo !== !!usuario.activo) {
      if (esUnoMismo && !cuerpo.activo) {
        throw new ErrorDemo(
          'No podés desactivar tu propio usuario: te quedarías afuera del sistema.', 403);
      }
      cambios.activo = !!cuerpo.activo;
    }
    if (cuerpo.nombre && cuerpo.nombre !== usuario.nombre) cambios.nombre = cuerpo.nombre;
    if (!Object.keys(cambios).length) {
      throw new ErrorDemo('No hay nada que cambiar en este usuario.', 409);
    }
    Object.assign(usuario, cambios);
    if ('rol' in cambios) auditarUsuario('cambio_rol', usuario, rolAnterior, usuario.rol);
    if ('activo' in cambios) {
      auditarUsuario(cambios.activo ? 'reactivacion' : 'desactivacion', usuario, rolAnterior, usuario.rol);
    }
    return {
      uid: usuario.uid, cambios,
      usuario: { ...usuario, estado: usuario.activo ? 'activo' : 'desactivado', rol_valido: true },
      vigencia: 'El cambio aplica desde la próxima operación de esa persona.',
    };
  }

  /* Un enlace nuevo para fijar la clave. El del alta se muestra una vez y no
     se guarda: si se perdió, no se recupera, se genera otro. */
  if (metodo === 'POST' && partes[0] === 'usuarios' && partes[2] === 'acceso') {
    const usuario = bd.usuarios.find((u) => u.uid === partes[1]);
    if (!usuario) throw new ErrorDemo(`No hay ficha de usuario para ${partes[1]}.`, 404);
    if (!usuario.activo) {
      throw new ErrorDemo(
        'Ese usuario está desactivado: el enlace se generaría igual y la persona '
        + 'seguiría sin poder entrar. Reactivalo primero.', 409);
    }
    const acceso = accesoDemo(usuario.email, 'regeneracion');
    auditarUsuario('enlace_acceso', usuario, usuario.rol, usuario.rol, { generado: true });
    return {
      uid: usuario.uid,
      usuario: { ...usuario, estado: 'activo', rol_valido: true },
      acceso,
    };
  }

  if (clave === 'GET /usuarios/auditoria') {
    return {
      items: [...bd.auditoriaUsuarios].reverse(),
      acciones: Object.entries(ACCIONES_USUARIO).map(([codigo, etiqueta]) => ({
        codigo, etiqueta, descripcion: '',
      })),
    };
  }

  /* ══════════════════════════════════════════════════════════════
     Fase 3
     ══════════════════════════════════════════════════════════════ */

  // ── R3.1 · Muestreo ──────────────────────────────────────────
  if (metodo === 'POST' && partes[0] === 'encuestas' && partes[2] === 'muestreo') {
    const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    const dimension = cuerpo.dimension || 'sexo';
    const cantidad = Number(cuerpo.cantidad) || 100;
    const umbrales = bd.umbralesFatiga[encuesta.panel_id] || { ...UMBRALES_DEFAULT };

    const categoriaDe = (persona) => (dimension === 'sexo' ? persona.sexo
      : dimension === 'tramo_etario' ? tramoEtario(persona.fecha_nacimiento)
      : persona.localidad) || '(sin dato)';

    const miembros = bd.membresias
      .filter((m) => m.panel_id === encuesta.panel_id && m.estado === 'activo')
      .map((m) => bd.personas.find((p) => p.id_persona === m.id_persona))
      .filter(Boolean);

    const objetivo = bd.objetivos.filter((o) => o.panel_id === encuesta.panel_id
      && o.dimension === dimension);
    const hayObjetivo = objetivo.length > 0;
    const total = miembros.length;
    const faltan = {};
    for (const o of objetivo) {
      const observados = miembros.filter((p) => categoriaDe(p) === o.categoria).length;
      faltan[o.categoria] = Math.max(0, Math.round(o.proporcion_objetivo * total) - observados);
    }

    const propuesta = [];
    const excluidos = [];
    const elegibles = {};
    for (const persona of miembros) {
      const convocatorias = bd.participaciones.filter((pa) =>
        pa.id_persona === persona.id_persona && pa.encuesta_id !== encuesta.id);
      const yaEnEsta = bd.participaciones.some((pa) =>
        pa.id_persona === persona.id_persona && pa.encuesta_id === encuesta.id);
      const consiente = bd.consentimientos.some((c) =>
        c.id_persona === persona.id_persona
        && c.finalidad === 'contacto_participacion' && c.estado === 'vigente');

      let motivo = null;
      if (!consiente) motivo = 'sin_consentimiento';
      else if (yaEnEsta) motivo = 'ya_convocado_a_esta_encuesta';
      else if (convocatorias.length >= umbrales.max_convocatorias_ventana) {
        motivo = 'demasiadas_convocatorias_recientes';
      }
      const fila = {
        id_persona: persona.id_persona,
        categoria: categoriaDe(persona),
        convocatorias_recientes: convocatorias.length,
        convocatorias_totales: convocatorias.length,
        respondidas: convocatorias.filter((c) => c.respondio).length,
        ultima_convocatoria: convocatorias.at(-1)?.convocado_en ?? null,
      };
      if (motivo) {
        excluidos.push({ ...fila, motivo, explicacion: EXPLICACIONES_MUESTREO[motivo] });
      } else {
        (elegibles[fila.categoria] ||= []).push(fila);
      }
    }

    const orden = Object.keys(hayObjetivo ? faltan : elegibles)
      .sort((a, b) => (faltan[b] || 0) - (faltan[a] || 0) || a.localeCompare(b));
    const avisos = [];
    if (!hayObjetivo) {
      avisos.push({
        tipo: 'sin_objetivo',
        mensaje: `El panel no tiene universo de referencia cargado para «${dimension}», `
          + 'así que no hay brecha que priorizar. La propuesta reparte parejo entre las '
          + 'categorías; para que priorice, cargá el objetivo de composición.',
      });
    }
    const totalFaltante = Object.values(faltan).reduce((a, b) => a + b, 0);
    if (hayObjetivo && !totalFaltante) {
      avisos.push({
        tipo: 'sin_brecha',
        mensaje: `El panel ya calza con su universo de referencia en «${dimension}»: `
          + 'no hay brecha que priorizar. La propuesta reparte parejo entre las '
          + 'categorías para no desbalancearlo.',
      });
    }
    for (const categoria of orden) {
      const cupo = hayObjetivo && totalFaltante
        ? Math.round((cantidad * (faltan[categoria] || 0)) / totalFaltante)
        : Math.floor(cantidad / Math.max(1, orden.length));
      const disponibles = (elegibles[categoria] || [])
        .sort((a, b) => a.convocatorias_recientes - b.convocatorias_recientes);
      const tomados = disponibles.slice(0, cupo);
      for (const c of tomados) {
        propuesta.push({ ...c, motivo_prioridad: hayObjetivo
          ? `faltan ${faltan[categoria] || 0} en «${categoria}»`
          : 'reparto parejo (sin objetivo cargado)' });
      }
      if (cupo > 0 && tomados.length < cupo && (faltan[categoria] || 0) > 0) {
        avisos.push({
          tipo: tomados.length ? 'segmento_con_elegibles_insuficientes' : 'segmento_sin_elegibles',
          dimension, categoria,
          faltan_en_el_panel: faltan[categoria] || 0,
          cupo_pedido: cupo, elegibles_encontrados: tomados.length,
          mensaje: `«${categoria}» tiene brecha (${faltan[categoria] || 0} personas) y `
            + (tomados.length
              ? `solo hay ${tomados.length} elegibles para los ${cupo} que harían falta.`
              : 'no hay ningún miembro elegible: todos están excluidos por fatiga, '
                + 'consentimiento o ya convocados.')
            + ' La brecha no se cierra con esta propuesta.',
        });
      }
      for (const sobrante of disponibles.slice(cupo)) {
        excluidos.push({ ...sobrante, motivo: 'cuota_del_segmento_ya_cubierta',
          explicacion: EXPLICACIONES_MUESTREO.cuota_del_segmento_ya_cubierta });
      }
    }
    if (propuesta.length < cantidad) {
      avisos.push({
        tipo: 'propuesta_mas_corta_que_lo_pedido',
        pedidas: cantidad, propuestas: propuesta.length,
        mensaje: `Se pidieron ${cantidad} y la propuesta trae ${propuesta.length}. `
          + (hayObjetivo && totalFaltante
            ? 'No se completó con gente de segmentos sin brecha a propósito: sumarlos '
              + 'alejaría al panel de su universo de referencia.'
            : 'No hay más miembros elegibles: mirá las exclusiones.'),
      });
    }

    const conteo = {};
    for (const e of excluidos) conteo[e.motivo] = (conteo[e.motivo] || 0) + 1;
    return {
      encuesta: { id: encuesta.id, nombre: encuesta.nombre, panel_id: encuesta.panel_id,
                  estado: encuesta.estado },
      dimension, cantidad_pedida: cantidad,
      umbrales: { ...umbrales, son_defaults: !bd.umbralesFatiga[encuesta.panel_id] },
      brecha_disponible: hayObjetivo,
      propuesta, avisos, excluidos,
      resumen_exclusiones: Object.entries(conteo)
        .sort((a, b) => b[1] - a[1])
        .map(([motivo, personas]) => ({ motivo, personas,
          explicacion: EXPLICACIONES_MUESTREO[motivo] })),
      convoca: false,
      nota: 'Es una sugerencia: nadie fue convocado.',
    };
  }

  if (metodo === 'GET' && partes[0] === 'paneles' && partes[2] === 'umbrales-fatiga') {
    const guardados = bd.umbralesFatiga[Number(partes[1])];
    return { ...(guardados || UMBRALES_DEFAULT), son_defaults: !guardados };
  }

  if (metodo === 'PUT' && partes[0] === 'paneles' && partes[2] === 'umbrales-fatiga') {
    const panelId = Number(partes[1]);
    const previos = bd.umbralesFatiga[panelId] || { ...UMBRALES_DEFAULT };
    bd.umbralesFatiga[panelId] = {
      max_convocatorias_ventana: Number(cuerpo.max_convocatorias_ventana ?? previos.max_convocatorias_ventana),
      ventana_dias: Number(cuerpo.ventana_dias ?? previos.ventana_dias),
      dias_minimos_entre: Number(cuerpo.dias_minimos_entre ?? previos.dias_minimos_entre),
      max_convocatorias_total: cuerpo.max_convocatorias_total == null || cuerpo.max_convocatorias_total === ''
        ? null : Number(cuerpo.max_convocatorias_total),
    };
    return { ...bd.umbralesFatiga[panelId], son_defaults: false };
  }

  // ── R3.3-R3.6 · Puntos, premios, canjes, bonos ───────────────
  if (metodo === 'GET' && partes[0] === 'panelistas' && partes[2] === 'puntos') {
    const idPersona = partes[1];
    const movimientos = bd.movimientos.filter((m) => m.id_persona === idPersona);
    return {
      id_persona: idPersona,
      saldo: movimientos.reduce((a, m) => a + m.puntos, 0),
      movimientos: [...movimientos].reverse(),
      por_vencer: [],
    };
  }

  if (clave === 'GET /premios') {
    const items = bd.premios.map((p) => ({
      ...p, disponible: p.activo && (p.stock === null || p.stock > 0),
    }));
    return { items: consulta.disponibles ? items.filter((p) => p.disponible) : items };
  }

  if (clave === 'POST /premios') {
    const premio = {
      id: bd.premios.length + 1,
      nombre: cuerpo.nombre, descripcion: cuerpo.descripcion || null,
      costo_puntos: Number(cuerpo.costo_puntos),
      stock: cuerpo.stock === null || cuerpo.stock === '' ? null : Number(cuerpo.stock),
      activo: true,
    };
    if (!premio.nombre) throw new ErrorDemo('El premio necesita un nombre.', 400);
    bd.premios.push(premio);
    return { ...premio, disponible: true };
  }

  if (metodo === 'PATCH' && partes[0] === 'premios') {
    const premio = bd.premios.find((p) => p.id === Number(partes[1]));
    if (!premio) throw new ErrorDemo('No existe el premio.', 404);
    for (const campo of ['nombre', 'descripcion', 'costo_puntos', 'stock', 'activo']) {
      if (campo in cuerpo) premio[campo] = cuerpo[campo];
    }
    if (premio.costo_puntos != null) premio.costo_puntos = Number(premio.costo_puntos);
    if (premio.stock === '' ) premio.stock = null;
    if (premio.stock !== null) premio.stock = Number(premio.stock);
    return { ...premio, disponible: premio.activo && (premio.stock === null || premio.stock > 0) };
  }

  if (clave === 'GET /canjes') {
    return { items: [...bd.canjes].reverse().map((c) => ({
      ...c, premio: bd.premios.find((p) => p.id === c.premio_id)?.nombre,
    })) };
  }

  if (clave === 'POST /canjes') {
    const premio = bd.premios.find((p) => p.id === Number(cuerpo.premio_id));
    if (!premio) throw new ErrorDemo('No existe el premio.', 404);
    const saldo = bd.movimientos
      .filter((m) => m.id_persona === cuerpo.id_persona)
      .reduce((a, m) => a + m.puntos, 0);
    if (saldo < premio.costo_puntos) {
      throw new ErrorDemo(
        `Saldo insuficiente: hay ${saldo} puntos y «${premio.nombre}» cuesta ${premio.costo_puntos}.`,
        400, { saldo, costo: premio.costo_puntos });
    }
    bd.movimientos.push({ id: bd.movimientos.length + 1, id_persona: cuerpo.id_persona,
      tipo: 'canje', puntos: -premio.costo_puntos, motivo: `canje · ${premio.nombre}`,
      creado_en: new Date().toISOString() });
    if (premio.stock !== null) premio.stock -= 1;
    const canje = { id: bd.canjes.length + 1, id_persona: cuerpo.id_persona,
      premio_id: premio.id, costo_puntos: premio.costo_puntos, estado: 'solicitado',
      creado_en: new Date().toISOString() };
    bd.canjes.push(canje);
    return { ...canje, premio: premio.nombre, saldo_restante: saldo - premio.costo_puntos };
  }

  if (metodo === 'PATCH' && partes[0] === 'canjes') {
    const canje = bd.canjes.find((c) => c.id === Number(partes[1]));
    if (!canje) throw new ErrorDemo('No existe el canje.', 404);
    if (canje.estado !== 'solicitado') {
      throw new ErrorDemo(`Un canje «${canje.estado}» no puede pasar a «${cuerpo.estado}».`, 400);
    }
    canje.estado = cuerpo.estado;
    canje.resuelto_en = new Date().toISOString();
    if (cuerpo.estado === 'cancelado') {
      bd.movimientos.push({ id: bd.movimientos.length + 1, id_persona: canje.id_persona,
        tipo: 'ajuste', puntos: canje.costo_puntos,
        motivo: `devolución por cancelación del canje ${canje.id}`,
        creado_en: new Date().toISOString() });
      const premio = bd.premios.find((p) => p.id === canje.premio_id);
      if (premio && premio.stock !== null) premio.stock += 1;
    }
    return { ...canje, premio: bd.premios.find((p) => p.id === canje.premio_id)?.nombre };
  }

  if (clave === 'POST /puntos/liquidar') {
    const encuestaId = Number(cuerpo.encuesta_id);
    const encuesta = bd.encuestas.find((e) => e.id === encuestaId);
    if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
    const base = 100;
    const bonos = bd.bonos.filter((b) => b.panel_id === encuesta.panel_id
      && (!b.hasta || new Date(b.hasta) > new Date()));
    const liquidados = [];
    for (const pa of bd.participaciones.filter((p) => p.encuesta_id === encuestaId)) {
      if (!pa.respondio || pa.calidad_estado !== 'ok') continue;
      if (bd.movimientos.some((m) => m.id_persona === pa.id_persona
          && m.encuesta_id === encuestaId && m.tipo === 'earn')) continue;
      const persona = bd.personas.find((p) => p.id_persona === pa.id_persona);
      const extra = bonos.filter((b) =>
        (b.dimension === 'sexo' && persona?.sexo === b.categoria)
        || (b.dimension === 'localidad' && persona?.localidad === b.categoria)
        || (b.dimension === 'tramo_etario' && tramoEtario(persona?.fecha_nacimiento) === b.categoria)
      ).reduce((a, b) => a + b.puntos_extra, 0);
      bd.movimientos.push({ id: bd.movimientos.length + 1, id_persona: pa.id_persona,
        tipo: 'earn', puntos: base + extra, encuesta_id: encuestaId,
        motivo: `participación de calidad · ${encuesta.nombre}`,
        creado_en: new Date().toISOString() });
      liquidados.push({ id_persona: pa.id_persona, puntos: base + extra, base, bono: extra });
    }
    return { encuesta: { id: encuesta.id, nombre: encuesta.nombre }, puntos_base: base,
      liquidados, saltados: [], total_puntos: liquidados.reduce((a, l) => a + l.puntos, 0) };
  }

  if (metodo === 'GET' && partes[0] === 'paneles' && partes[2] === 'bonos') {
    const panelId = Number(partes[1]);
    return { items: bd.bonos.filter((b) => b.panel_id === panelId).map((b) => ({
      ...b, vigente: !b.hasta || new Date(b.hasta) > new Date(),
    })) };
  }

  if (metodo === 'POST' && partes[0] === 'paneles' && partes[2] === 'bonos') {
    const bono = { id: bd.bonos.length + 1, panel_id: Number(partes[1]),
      dimension: cuerpo.dimension, categoria: cuerpo.categoria,
      puntos_extra: Number(cuerpo.puntos_extra),
      desde: new Date().toISOString(), hasta: cuerpo.hasta || null };
    if (!bono.categoria) throw new ErrorDemo('El bono necesita una categoría.', 400);
    bd.bonos.push(bono);
    return { ...bono, vigente: true };
  }

  // ── R3.7 · Inscripciones ─────────────────────────────────────
  if (clave === 'GET /inscripciones/formulario') {
    const textos = bd.textosConsentimiento.filter((t) => t.activo
      && t.finalidad === 'contacto_participacion').slice(-1);
    return { campos: ['nombre', 'documento', 'email', 'celular', 'fecha_nacimiento',
                      'sexo', 'localidad'],
             obligatorios: ['nombre', 'email'], textos, puede_recibir: textos.length > 0 };
  }

  if (clave === 'POST /inscripciones') {
    if (cuerpo.acepto_consentimiento !== true) {
      throw new ErrorDemo('Para inscribirte necesitás aceptar el consentimiento.', 400);
    }
    const datos = cuerpo.persona || {};
    const previa = bd.personas.find((p) =>
      (datos.documento && p.documento === datos.documento)
      || (datos.email && (p.email || '').toLowerCase() === datos.email.toLowerCase()));
    bd.inscripciones.push({
      id: bd.inscripciones.length + 1, ...datos,
      finalidades: ['contacto_participacion'],
      version_texto: bd.textosConsentimiento.at(-1)?.version || 'demo',
      acepto_en: new Date().toISOString(),
      resolucion: previa ? 'reutiliza' : 'crea',
      id_persona_previa: previa?.id_persona ?? null,
      estado: 'pendiente', id_persona: null, panel_id: null,
      resuelto_por: null, resuelto_en: null, motivo_rechazo: null,
      origen: 'landing', creado_en: new Date().toISOString(),
    });
    return { estado: 'recibida',
      mensaje: 'Recibimos tu inscripción. Vamos a revisarla y te vamos a contactar. '
             + 'No hace falta que la envíes de nuevo.' };
  }

  if (clave === 'GET /inscripciones') {
    const pedido = consulta.estado || 'pendiente';
    return { items: bd.inscripciones.filter((i) => i.estado === pedido).reverse() };
  }

  if (metodo === 'POST' && partes[0] === 'inscripciones' && partes[2] === 'aprobar') {
    const inscripcion = bd.inscripciones.find((i) => i.id === Number(partes[1]));
    if (!inscripcion) throw new ErrorDemo('No existe la inscripción.', 404);
    if (inscripcion.estado !== 'pendiente') {
      throw new ErrorDemo(`La inscripción ya está «${inscripcion.estado}».`, 400);
    }
    let idPersona = inscripcion.id_persona_previa;
    if (!idPersona) {
      idPersona = `demo-${bd.personas.length + 1}-${Date.now().toString(36)}`;
      bd.personas.push({ id_persona: idPersona, nombre: inscripcion.nombre,
        documento: inscripcion.documento, email: inscripcion.email,
        celular: inscripcion.celular, fecha_nacimiento: inscripcion.fecha_nacimiento,
        sexo: inscripcion.sexo, localidad: inscripcion.localidad,
        creado_en: new Date().toISOString() });
    }
    bd.consentimientos.push({ id_persona: idPersona, finalidad: 'contacto_participacion',
      estado: 'vigente', version_texto: inscripcion.version_texto,
      otorgado_en: new Date().toISOString() });
    if (cuerpo.panel_id) {
      bd.membresias.push({ panel_id: Number(cuerpo.panel_id), id_persona: idPersona,
        estado: 'activo', fecha_alta: new Date().toISOString() });
    }
    inscripcion.estado = 'aprobada';
    inscripcion.id_persona = idPersona;
    inscripcion.resuelto_en = new Date().toISOString();
    return { estado: 'aprobada', inscripcion_id: inscripcion.id, id_persona: idPersona,
      persona: inscripcion.id_persona_previa ? 'reutilizada' : 'creada',
      panel_id: cuerpo.panel_id ?? null };
  }

  if (metodo === 'POST' && partes[0] === 'inscripciones' && partes[2] === 'rechazar') {
    const inscripcion = bd.inscripciones.find((i) => i.id === Number(partes[1]));
    if (!inscripcion) throw new ErrorDemo('No existe la inscripción.', 404);
    inscripcion.estado = 'rechazada';
    inscripcion.motivo_rechazo = cuerpo.motivo || null;
    inscripcion.resuelto_en = new Date().toISOString();
    return { estado: 'rechazada', inscripcion_id: inscripcion.id };
  }

  if (clave === 'GET /textos-consentimiento') {
    return { items: [...bd.textosConsentimiento].reverse() };
  }

  if (clave === 'POST /textos-consentimiento') {
    const version = (cuerpo.version || '').trim();
    const finalidad = cuerpo.finalidad || 'contacto_participacion';
    if (!version) throw new ErrorDemo('La versión necesita un identificador.', 400);
    if (!(cuerpo.cuerpo || '').trim()) {
      throw new ErrorDemo('El texto de consentimiento no puede estar vacío.', 400);
    }
    if (bd.textosConsentimiento.some((t) => t.finalidad === finalidad && t.version === version)) {
      throw new ErrorDemo(
        `La versión «${version}» de ${finalidad} ya existe y no se puede reescribir: `
        + 'quien la consintió aceptó ese texto. Publicá una versión nueva.', 400);
    }
    const texto = { id: bd.textosConsentimiento.length + 1, finalidad, version,
      cuerpo: cuerpo.cuerpo.trim(), activo: true, creado_por: 'demo',
      creado_en: new Date().toISOString() };
    bd.textosConsentimiento.push(texto);
    return texto;
  }

  // ── R3.11 · Panel desde una consulta ─────────────────────────
  if (clave === 'POST /paneles/desde-consulta') {
    let ids = (cuerpo.resultado?.items || []).map((i) => i.id_persona);
    if (!ids.length) throw new ErrorDemo('El resultado no tiene ningún individuo.', 400);
    // R-LN.2 — afuera por defecto, y se avisa cuántos.
    const enListaNegra = ids.filter((id) => listaNegraDe(id)).length;
    if (!cuerpo.incluir_lista_negra) ids = ids.filter((id) => !listaNegraDe(id));
    const panel = { id: bd.paneles.length + 1, nombre: cuerpo.nombre,
      descripcion: cuerpo.descripcion || null, estado: 'activo',
      origen: 'consulta', creado_en: new Date().toISOString() };
    bd.paneles.push(panel);
    let altas = 0;
    for (const idPersona of ids) {
      if (bd.membresias.some((m) => m.panel_id === panel.id && m.id_persona === idPersona)) continue;
      bd.membresias.push({ panel_id: panel.id, id_persona: idPersona, estado: 'activo',
        fecha_alta: new Date().toISOString() });
      altas += 1;
    }
    const noConvocables = ids.filter((idPersona) => !bd.consentimientos.some((c) =>
      c.id_persona === idPersona && c.finalidad === 'contacto_participacion'
      && c.estado === 'vigente'));
    return { ...panel, miembros: ids.length, altas, ya_eran_miembros: ids.length - altas,
      no_encontrados: [], no_convocables: noConvocables,
      aviso: noConvocables.length ? { personas: noConvocables.length,
        mensaje: `${noConvocables.length} de los ${ids.length} integrantes no tienen `
               + 'consentimiento vigente de contacto. Son miembros del panel, pero no '
               + 'pueden ser convocados hasta regularizarlo.' } : null,
      registrado_como_reidentificacion: true,
      excluidos_lista_negra: cuerpo.incluir_lista_negra ? 0 : enListaNegra,
      incluidos_en_lista_negra: cuerpo.incluir_lista_negra ? enListaNegra : 0 };
  }

  // ── R3.10 · Exportación identificada ─────────────────────────
  if (clave === 'POST /consultas/csv-identificado') {
    const items = cuerpo.reidentificacion?.items || [];
    if (!items.length) {
      throw new ErrorDemo(
        'La exportación con datos necesita un resultado ya reidentificado. '
        + 'Pedí primero la reidentificación y mandá su respuesta acá.', 400);
    }
    const campos = ['id_persona', 'nombre', 'documento', 'email', 'celular', 'contacto',
                    'sexo', 'localidad', 'tramo_etario'];
    const puntajes = Object.fromEntries(
      (cuerpo.resultado?.items || []).map((i) => [i.id_persona, i.puntaje]));
    const filas = items.map((p) => [...campos.map((c) => p[c] ?? ''),
                                    puntajes[p.id_persona] ?? '', ''].join(','));
    const ahora = new Date();
    const sello = `${ahora.getFullYear()}${String(ahora.getMonth() + 1).padStart(2, '0')}`
      + `${String(ahora.getDate()).padStart(2, '0')}-`
      + `${String(ahora.getHours()).padStart(2, '0')}${String(ahora.getMinutes()).padStart(2, '0')}`;
    return {
      csv: ['# ATENCIÓN: este archivo contiene datos personales de panelistas.',
            [...campos, 'puntaje', 'evidencia'].join(','), ...filas].join('\n'),
      nombre_archivo: `consulta-CON-DATOS-PERSONALES-${sello}.csv`,
      personas: items.length, contiene_datos_personales: true,
    };
  }

  // ══ Fase 4 · 4B — Inteligencia ═══════════════════════════════

  /* R4.1.a — el historial de atributos. En la demo los valores nunca
     cambiaron, así que cada uno tiene una sola fila abierta con `desde`
     vacío: es el primer valor conocido, que es exactamente lo que el backend
     devuelve para lo que venía de antes del historial. */
  if (metodo === 'GET' && partes[0] === 'panelistas'
      && partes[2] === 'atributos' && partes[3] === 'historial') {
    const persona = bd.personas.find((p) => p.id_persona === partes[1]);
    if (!persona) throw new ErrorDemo('No existe la persona.', 404);
    return {
      items: atributosDe(persona)
        .filter((a) => a.tipo !== 'derivado')
        .filter((a) => !consulta.clave || a.clave === consulta.clave)
        .map((a) => ({ ...a, desde: null, hasta: null, vigente: true })),
    };
  }

  /* R4.1.b — las preguntas del corpus, para elegir la primera de una serie. */
  if (clave === 'GET /preguntas') {
    const serie = consulta.serie
      ? bd.series.find((s) => s.clave === consulta.serie) : null;
    const yaEstan = new Set((serie?.preguntas || []).map((p) => p.pregunta_id));
    return {
      items: bd.semantica.preguntas
        .filter((q) => !consulta.cuestionario
          || q.cuestionario_id === Number(consulta.cuestionario))
        .map((q) => {
          const cuestionario = bd.semantica.cuestionarios
            .find((c) => c.id === q.cuestionario_id);
          return {
            pregunta_id: q.id, codigo: q.codigo, texto: q.texto, tipo: q.tipo,
            opciones: q.opciones, cuestionario_id: q.cuestionario_id,
            ola: cuestionario?.nombre, fecha_campo: cuestionario?.fecha_campo,
            ya_en_la_serie: yaEstan.has(q.id),
          };
        }),
    };
  }

  /* R4.1.b — series. */
  if (clave === 'GET /series') {
    return {
      items: bd.series
        .filter((s) => s.activa || consulta.inactivas)
        .map((s) => ({
          id: s.id, clave: s.clave, nombre: s.nombre,
          descripcion: s.descripcion, activa: s.activa,
          preguntas: s.preguntas.length, categorias: s.categorias.length,
          creada_en: s.creada_en,
        })),
    };
  }

  if (metodo === 'POST' && clave === 'POST /series') {
    const claveNueva = (cuerpo.clave || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,48}$/.test(claveNueva)) {
      throw new ErrorDemo(
        'La clave de una serie va en minúsculas, empieza con letra y admite '
        + 'letras, números y guion bajo.', 400);
    }
    if (bd.series.some((s) => s.clave === claveNueva)) {
      throw new ErrorDemo(`Ya existe una serie con la clave «${claveNueva}».`, 409);
    }
    const serie = {
      id: siguiente('serie'), clave: claveNueva,
      nombre: (cuerpo.nombre || '').trim(), descripcion: null, activa: true,
      creada_en: ahora(),
      categorias: (cuerpo.categorias || []).map((c, i) => ({
        id: i + 1, clave: c.clave, etiqueta: c.etiqueta || c.clave,
        orden: (i + 1) * 10,
      })),
      preguntas: [],
    };
    bd.series.push(serie);
    auditarSerie(serie.clave, 'alta', { nombre: serie.nombre });
    return serieCompleta(serie);
  }

  if (partes[0] === 'series' && partes.length >= 2) {
    const serie = bd.series.find((s) => s.clave === partes[1]);
    if (!serie) throw new ErrorDemo(`No existe la serie «${partes[1]}».`, 404);

    if (metodo === 'GET' && partes.length === 2) return serieCompleta(serie);

    if (metodo === 'PATCH' && partes.length === 2) {
      ['nombre', 'descripcion'].forEach((campo) => {
        if (campo in cuerpo) serie[campo] = (cuerpo[campo] || '').trim() || null;
      });
      if ('activa' in cuerpo) serie.activa = Boolean(cuerpo.activa);
      auditarSerie(serie.clave, serie.activa === false ? 'baja' : 'edicion', cuerpo);
      return serieCompleta(serie);
    }

    if (metodo === 'POST' && partes[2] === 'categorias') {
      serie.categorias.push({
        id: serie.categorias.length + 1, clave: cuerpo.clave,
        etiqueta: cuerpo.etiqueta || cuerpo.clave,
        orden: (serie.categorias.length + 1) * 10,
      });
      auditarSerie(serie.clave, 'categoria', cuerpo);
      return serieCompleta(serie);
    }

    if (metodo === 'POST' && partes[2] === 'preguntas') {
      const preguntaId = Number(cuerpo.pregunta_id);
      const pregunta = bd.semantica.preguntas.find((q) => q.id === preguntaId);
      if (!pregunta) throw new ErrorDemo('No existe la pregunta.', 404);
      const cuestionario = bd.semantica.cuestionarios
        .find((c) => c.id === pregunta.cuestionario_id);
      const yaDeEsaOla = serie.preguntas
        .filter((p) => p.cuestionario_id === pregunta.cuestionario_id);
      let fila = serie.preguntas.find((p) => p.pregunta_id === preguntaId);
      if (!fila) {
        fila = { pregunta_id: preguntaId, cuestionario_id: pregunta.cuestionario_id,
                 mapeo: {}, origen: cuerpo.origen || 'declarada' };
        serie.preguntas.push(fila);
      } else { fila.origen = cuerpo.origen || fila.origen; }
      if (cuerpo.mapeo) fila.mapeo = { ...fila.mapeo, ...cuerpo.mapeo };
      auditarSerie(serie.clave, 'pregunta_agregada',
                   { pregunta_id: preguntaId, ola: cuestionario?.nombre });
      const salida = serieCompleta(serie);
      if (yaDeEsaOla.length) {
        salida.aviso = `La serie ya tenía ${yaDeEsaOla.length} pregunta(s) de la `
          + `ola «${cuestionario?.nombre}». Al comparar entre olas, esa gente `
          + 'se contaría dos veces.';
      }
      return salida;
    }

    if (metodo === 'DELETE' && partes[2] === 'preguntas') {
      const preguntaId = Number(partes[3]);
      serie.preguntas = serie.preguntas.filter((p) => p.pregunta_id !== preguntaId);
      auditarSerie(serie.clave, 'pregunta_quitada', { pregunta_id: preguntaId });
      return serieCompleta(serie);
    }

    if (metodo === 'PUT' && partes[2] === 'preguntas' && partes[4] === 'mapeo') {
      const preguntaId = Number(partes[3]);
      const fila = serie.preguntas.find((p) => p.pregunta_id === preguntaId);
      if (!fila) throw new ErrorDemo('Esa pregunta no está en la serie.', 404);
      const validas = new Set(serie.categorias.map((c) => c.clave));
      const desconocidas = Object.values(cuerpo.mapeo || {})
        .filter((c) => c && !validas.has(c));
      if (desconocidas.length) {
        throw new ErrorDemo(
          `La serie no tiene las categorías ${desconocidas.join(', ')}.`, 400);
      }
      fila.mapeo = { ...(cuerpo.mapeo || {}) };
      auditarSerie(serie.clave, 'mapeo', { pregunta_id: preguntaId });
      return serieCompleta(serie);
    }

    /* Sugerencias. En la demo el parecido se calcula con palabras
       compartidas en vez de embeddings: alcanza para que la pantalla se
       comporte igual, que es lo que la demo tiene que mostrar. */
    if (metodo === 'GET' && partes[2] === 'sugerencias') {
      const cubiertas = new Set(serie.preguntas.map((p) => p.cuestionario_id));
      const referencia = serie.preguntas
        .map((p) => bd.semantica.preguntas.find((q) => q.id === p.pregunta_id))
        .filter(Boolean);
      if (!referencia.length) {
        return { serie: serie.clave, propone_no_agrega: true, sugerencias: [],
                 motivo: 'La serie no tiene todavía ninguna pregunta: sin una '
                   + 'de referencia no hay contra qué comparar. Agregá la '
                   + 'primera a mano y de ahí en más el sistema propone las '
                   + 'de las otras olas.' };
      }
      const sugerencias = bd.semantica.preguntas
        .filter((q) => !cubiertas.has(q.cuestionario_id))
        .map((q) => {
          const distancia = Math.min(...referencia.map((r) => 1 - parecido(r.texto, q.texto)));
          const cuestionario = bd.semantica.cuestionarios
            .find((c) => c.id === q.cuestionario_id);
          return {
            pregunta_id: q.id, codigo: q.codigo, texto: q.texto, tipo: q.tipo,
            opciones: q.opciones, cuestionario_id: q.cuestionario_id,
            ola: cuestionario?.nombre, fecha_campo: cuestionario?.fecha_campo,
            distancia: Number(distancia.toFixed(4)),
          };
        })
        /* El umbral de la demo es más flojo que el del backend a propósito:
           acá el parecido es Jaccard de palabras y allá es coseno sobre
           embeddings, que reconoce «bebida de consumo habitual» y «bebida que
           consume habitualmente» como casi lo mismo y Jaccard no. Con el
           umbral del backend la demo no propondría nada y la pantalla
           parecería rota. */
        .filter((s) => s.distancia <= 0.9)
        .sort((a, b) => a.distancia - b.distancia)
        .slice(0, 20);
      return { serie: serie.clave, propone_no_agrega: true, sugerencias };
    }

    if (metodo === 'GET' && partes[2] === 'auditoria') {
      return { items: bd.auditoriaSeries
        .filter((r) => r.serie === serie.clave).slice().reverse() };
    }

    if (metodo === 'GET' && partes[2] === 'transiciones') {
      return transicionesDemo(serie);
    }
  }

  /* R4.1.c — la línea de tiempo de una persona. */
  if (metodo === 'GET' && partes[0] === 'panelistas' && partes[2] === 'longitudinal') {
    const persona = bd.personas.find((p) => p.id_persona === partes[1]);
    if (!persona) throw new ErrorDemo('No existe la persona.', 404);
    const olas = bd.participaciones
      .filter((p) => p.id_persona === persona.id_persona)
      .map((p) => {
        const encuesta = bd.encuestas.find((e) => e.id === p.encuesta_id);
        const panel = bd.paneles.find((x) => x.id === encuesta?.panel_id);
        return { participacion: p, encuesta, panel };
      })
      .filter((o) => o.encuesta)
      .sort((a, b) => String(a.encuesta.fecha_campo || '')
        .localeCompare(String(b.encuesta.fecha_campo || '')));
    bd.reidentificaciones.push({
      id: siguiente('reident'), id_persona: persona.id_persona,
      motivo: 'ficha', contexto: { vista: 'longitudinal', olas: olas.length },
      actor_email: 'demo@equipos.com.uy', creado_en: ahora(),
    });
    return {
      id_persona: persona.id_persona, nombre: persona.nombre,
      estado: persona.estado,
      olas: olas.map(({ participacion, encuesta, panel }) => ({
        encuesta_id: encuesta.id, encuesta: encuesta.nombre,
        panel: panel?.nombre, panel_id: panel?.id,
        fecha_campo: encuesta.fecha_campo,
        convocado_en: participacion.convocado_en,
        respondio: participacion.respondio,
        respondio_en: participacion.respondio_en || null,
        calidad_estado: participacion.calidad_estado || 'pendiente',
        origen: participacion.origen, ref_estudio: encuesta.ref_estudio,
        respuestas: respuestasDe(persona.id_persona, encuesta.ref_estudio),
      })),
      aviso: olas.length === 1
        ? 'Esta persona participó en una sola ola: no hay evolución que '
          + 'mostrar todavía.' : null,
    };
  }

  /* R4.2 — pesos del optimizador. */
  if (partes[0] === 'paneles' && partes[2] === 'pesos-optimizador') {
    const panelId = Number(partes[1]);
    if (metodo === 'PUT') {
      const nuevos = { ...PESOS_DEMO, ...(bd.pesosOptimizador[panelId] || {}) };
      ['peso_brecha', 'peso_fatiga', 'peso_equidad'].forEach((k) => {
        if (k in cuerpo) {
          const valor = Number(cuerpo[k]);
          if (Number.isNaN(valor)) throw new ErrorDemo(`«${k}» tiene que ser un número.`, 400);
          if (valor < 0) {
            throw new ErrorDemo(
              `«${k}» no puede ser negativo: un peso negativo invertiría el `
              + 'sentido de la restricción.', 400);
          }
          nuevos[k] = valor;
        }
      });
      bd.pesosOptimizador[panelId] = nuevos;
      return { ...nuevos, configurados: true,
               actualizado_por: 'demo@equipos.com.uy', actualizado_en: ahora() };
    }
    const guardados = bd.pesosOptimizador[panelId];
    return guardados
      ? { ...guardados, configurados: true,
          actualizado_por: 'demo@equipos.com.uy', actualizado_en: ahora() }
      : { ...PESOS_DEMO, configurados: false };
  }

  if (metodo === 'GET' && partes[0] === 'encuestas' && partes[2] === 'optimizar') {
    return partes[3] === 'comparar'
      ? compararDemo(Number(partes[1]), consulta)
      : optimizarDemo(Number(partes[1]), consulta);
  }

  throw new ErrorDemo(`El modo demo no implementa ${clave}.`, 404);
}

/* ── Fase 4 · 4B · ayudantes de la demo ─────────────────────────── */

const PESOS_DEMO = { peso_brecha: 10.0, peso_fatiga: 1.0, peso_equidad: 0.5 };

/* La categoría de una persona en la dimensión de cuota. Misma resolución que
   usa el muestreo por reglas, para que los dos métodos vean lo mismo. */
function categoriaEnDimension(persona, dimension) {
  if (dimension === 'sexo') return persona.sexo || '(sin dato)';
  if (dimension === 'tramo_etario') {
    return tramoEtario(persona.fecha_nacimiento) || '(sin dato)';
  }
  if (dimension === 'localidad') return persona.localidad || '(sin dato)';
  return (persona.atributos || {})[dimension] || '(sin dato)';
}

/* Los candidatos que pasan todas las restricciones duras. Las blandas no
   filtran acá: se penalizan después, que es justamente la diferencia entre
   el optimizador y las reglas. */
function elegiblesDemo(encuesta, dimension, umbrales) {
  const elegibles = [];
  const excluidos = [];
  const conteo = {};
  bd.membresias
    .filter((m) => m.panel_id === encuesta.panel_id && m.estado === 'activo')
    .map((m) => bd.personas.find((p) => p.id_persona === m.id_persona))
    .filter(Boolean)
    .forEach((persona) => {
      const convocatorias = bd.participaciones.filter((pa) =>
        pa.id_persona === persona.id_persona && pa.encuesta_id !== encuesta.id);
      const yaEnEsta = bd.participaciones.some((pa) =>
        pa.id_persona === persona.id_persona && pa.encuesta_id === encuesta.id);
      const consiente = bd.consentimientos.some((c) =>
        c.id_persona === persona.id_persona
        && c.finalidad === 'contacto_participacion' && c.estado === 'vigente');

      let motivo = null;
      if (!consiente) motivo = 'sin_consentimiento';
      else if (yaEnEsta) motivo = 'ya_convocado_a_esta_encuesta';
      else if (convocatorias.length >= umbrales.max_convocatorias_ventana) {
        motivo = 'demasiadas_convocatorias_recientes';
      }

      const fila = {
        id_persona: persona.id_persona,
        categoria: categoriaEnDimension(persona, dimension),
        recientes: convocatorias.length,
        totales: convocatorias.length,
        respondidas: convocatorias.filter((c) => c.respondio).length,
      };
      if (motivo) {
        conteo[motivo] = (conteo[motivo] || 0) + 1;
        excluidos.push({
          id_persona: fila.id_persona, categoria: fila.categoria, motivo,
          explicacion: EXPLICACIONES_MUESTREO[motivo] || motivo,
          convocatorias_recientes: fila.recientes,
          convocatorias_totales: fila.totales,
        });
      } else { elegibles.push(fila); }
    });
  return { elegibles, excluidos, conteo };
}

/* Cuántas personas de cada categoría querría tener la muestra. Con universo
   cargado, su proporción por el tamaño; sin él, el reparto proporcional a los
   elegibles, que es lo más neutro que se puede hacer sin inventar un
   universo. */
function objetivosDemo(panelId, dimension, cantidad, elegibles) {
  const cargados = bd.objetivos.filter((o) =>
    o.panel_id === panelId && o.dimension === dimension);
  if (cargados.length) {
    const objetivos = {};
    cargados.forEach((o) => {
      objetivos[o.categoria] = Math.round(o.proporcion_objetivo * cantidad);
    });
    return { objetivos, hay_objetivo: true };
  }
  const porCategoria = {};
  elegibles.forEach((c) => {
    porCategoria[c.categoria] = (porCategoria[c.categoria] || 0) + 1;
  });
  const total = Object.values(porCategoria).reduce((s, n) => s + n, 0) || 1;
  const objetivos = {};
  Object.entries(porCategoria).forEach(([categoria, n]) => {
    objetivos[categoria] = Math.round((n / total) * cantidad);
  });
  return { objetivos, hay_objetivo: false };
}

function auditarSerie(serie, accion, detalle) {
  bd.auditoriaSeries.push({
    serie, accion, detalle: detalle || {},
    actor: 'demo@equipos.com.uy', creado_en: ahora(),
  });
}

function serieCompleta(serie) {
  return {
    id: serie.id, clave: serie.clave, nombre: serie.nombre,
    descripcion: serie.descripcion, activa: serie.activa,
    creada_en: serie.creada_en, categorias: serie.categorias,
    preguntas: serie.preguntas.map((fila) => {
      const pregunta = bd.semantica.preguntas.find((q) => q.id === fila.pregunta_id);
      const cuestionario = bd.semantica.cuestionarios
        .find((c) => c.id === fila.cuestionario_id);
      const opciones = pregunta?.opciones || {};
      return {
        id: fila.pregunta_id, pregunta_id: fila.pregunta_id,
        codigo: pregunta?.codigo, texto: pregunta?.texto, tipo: pregunta?.tipo,
        opciones, origen: fila.origen, ola: cuestionario?.nombre,
        cuestionario_id: fila.cuestionario_id,
        ref_estudio: cuestionario?.ref_estudio,
        fecha_campo: cuestionario?.fecha_campo, mapeo: fila.mapeo,
        sin_mapear: Object.keys(opciones).filter((o) => !fila.mapeo[o]),
      };
    }),
  };
}

/* Parecido por palabras compartidas (Jaccard). En el backend esto es
   similitud de embeddings; acá alcanza con que ordene igual para que la
   pantalla se comporte igual. */
function parecido(a, b) {
  const palabras = (texto) => new Set(String(texto || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zñ\s]/g, ' ').split(/\s+/)
    .filter((p) => p.length > 3)
    // Una raíz corta, para que «consume» y «consumo» cuenten como la misma
    // palabra. Es la aproximación más barata a lo que el coseno sobre
    // embeddings hace de verdad.
    .map((p) => p.slice(0, 5)));
  const unos = palabras(a);
  const otros = palabras(b);
  if (!unos.size || !otros.size) return 0;
  const comunes = [...unos].filter((p) => otros.has(p)).length;
  return comunes / (unos.size + otros.size - comunes);
}

function respuestasDe(idPersona, refEstudio) {
  const cuestionario = bd.semantica.cuestionarios
    .find((c) => c.ref_estudio === refEstudio);
  const individuo = bd.semantica.individuos.find((i) => i.id_persona === idPersona);
  if (!cuestionario || !individuo) return [];
  return bd.semantica.preguntas
    .filter((q) => q.cuestionario_id === cuestionario.id)
    .map((q) => {
      const respuesta = bd.semantica.respuestas
        .find((r) => r.pregunta_id === q.id && r.individuo_id === individuo.id);
      return respuesta
        ? { codigo: q.codigo, texto: q.texto, tipo: q.tipo,
            respuesta: respuesta.valor_texto }
        : null;
    })
    .filter(Boolean);
}

const SIN_MAPEAR_DEMO = '(sin mapear)';
const SIN_RESPUESTA_DEMO = '(no respondió)';

function categoriaDemo(valor, opciones, mapeo) {
  if (valor == null || String(valor).trim() === '') return SIN_RESPUESTA_DEMO;
  const texto = String(valor).trim();
  let clave = texto;
  Object.entries(opciones || {}).forEach(([opcion, etiqueta]) => {
    if (String(etiqueta).trim().toLowerCase() === texto.toLowerCase()) clave = opcion;
  });
  return mapeo[clave] || mapeo[texto] || SIN_MAPEAR_DEMO;
}

function transicionesDemo(serie) {
  const completa = serieCompleta(serie);
  if (completa.preguntas.length < 2) {
    throw new ErrorDemo(
      `La serie «${serie.clave}» tiene ${completa.preguntas.length} pregunta(s): `
      + 'para ver un movimiento hacen falta dos olas.', 400);
  }
  /* Mismo orden que el backend: por fecha de campo, y las que no la tienen
     al final. Ponerlas primero haría que «la primera ola» de una serie fuera
     la que menos se sabe cuándo pasó. */
  const ordenadas = completa.preguntas.slice().sort((a, b) =>
    String(a.fecha_campo || '9999').localeCompare(String(b.fecha_campo || '9999')));
  const origen = ordenadas[0];
  const destino = ordenadas[ordenadas.length - 1];

  const leer = (pregunta) => {
    const salida = {};
    bd.semantica.respuestas
      .filter((r) => r.pregunta_id === pregunta.pregunta_id)
      .forEach((r) => {
        const individuo = bd.semantica.individuos.find((i) => i.id === r.individuo_id);
        if (individuo) {
          salida[individuo.id_persona] =
            categoriaDemo(r.valor_texto, pregunta.opciones, pregunta.mapeo);
        }
      });
    return salida;
  };

  const antes = leer(origen);
  const despues = leer(destino);
  const enLasDos = Object.keys(antes).filter((id) => id in despues);
  const matriz = {};
  enLasDos.forEach((id) => {
    const cl = `${antes[id]}→${despues[id]}`;
    matriz[cl] = (matriz[cl] || 0) + 1;
  });
  const categorias = completa.categorias.map((c) => c.clave);
  const estables = categorias.reduce(
    (suma, c) => suma + (matriz[`${c}→${c}`] || 0), 0);

  return {
    serie: serie.clave,
    desde: { cuestionario_id: origen.cuestionario_id, ola: origen.ola,
             fecha_campo: origen.fecha_campo, codigo: origen.codigo },
    hasta: { cuestionario_id: destino.cuestionario_id, ola: destino.ola,
             fecha_campo: destino.fecha_campo, codigo: destino.codigo },
    categorias,
    en_las_dos_olas: enLasDos.length,
    celdas: Object.entries(matriz).map(([cl, personas]) => {
      const [desde, hasta] = cl.split('→');
      return { desde, hasta, personas };
    }),
    estables,
    se_movieron: enLasDos.length - estables,
    solo_en_una: {
      solo_al_inicio: Object.keys(antes).filter((id) => !(id in despues)).length,
      solo_al_final: Object.keys(despues).filter((id) => !(id in antes)).length,
      aviso: 'No entran en la matriz: no hay un «de dónde» o un «a dónde» para '
        + 'ellas, y ponerlas en la diagonal diría que no cambiaron.',
    },
    sin_mapear: enLasDos.filter((id) =>
      antes[id] === SIN_MAPEAR_DEMO || despues[id] === SIN_MAPEAR_DEMO).length,
  };
}

/* El optimizador de la demo: el mismo voraz del backend, sobre los datos de
   memoria. Se replica en vez de simplificarse porque lo que la pantalla
   tiene que mostrar —el «por qué entró» de cada uno— sale justamente de la
   cuenta. */
function optimizarDemo(encuestaId, consulta, topeVentana) {
  const encuesta = bd.encuestas.find((e) => e.id === encuestaId);
  if (!encuesta) throw new ErrorDemo(`No existe la encuesta ${encuestaId}.`, 404);
  const dimension = consulta.dimension || 'sexo';
  const cantidad = Number(consulta.cantidad) || 100;
  if (cantidad <= 0) throw new ErrorDemo('«cantidad» tiene que ser mayor que cero.', 400);

  const umbrales = { ...UMBRALES_DEFAULT, ...(bd.umbralesFatiga[encuesta.panel_id] || {}) };
  if (topeVentana != null) umbrales.max_convocatorias_ventana = topeVentana;
  const pesos = { ...PESOS_DEMO, ...(bd.pesosOptimizador[encuesta.panel_id] || {}) };

  const { elegibles, excluidos, conteo } = elegiblesDemo(encuesta, dimension, umbrales);
  const objetivos = objetivosDemo(encuesta.panel_id, dimension, cantidad, elegibles);
  const hayObjetivo = objetivos.hay_objetivo;

  const promedio = elegibles.length
    ? elegibles.reduce((s, c) => s + c.totales, 0) / elegibles.length : 0;
  const restantes = [...elegibles];
  const seleccion = [];
  const contados = {};
  const escala = Math.max(1, cantidad);

  while (restantes.length && seleccion.length < cantidad) {
    let mejor = null;
    let mejorClave = null;
    let detalle = null;
    restantes.forEach((c) => {
      const deficit = (objetivos.objetivos[c.categoria] || 0) - (contados[c.categoria] || 0);
      const aporte = pesos.peso_brecha * (2 * deficit - 1) / escala;
      const fatiga = pesos.peso_fatiga
        * Math.min(1, c.recientes / Math.max(1, umbrales.max_convocatorias_ventana));
      const equidad = pesos.peso_equidad * (c.totales / (1 + promedio));
      const puntaje = aporte - fatiga - equidad;
      const cl = [puntaje, -c.recientes, -c.totales, c.respondidas, c.id_persona];
      if (!mejorClave || comparaClaves(cl, mejorClave) > 0) {
        mejor = c; mejorClave = cl;
        detalle = { deficit, aporte, fatiga, equidad, puntaje };
      }
    });
    if (hayObjetivo && detalle.deficit <= 0) break;
    restantes.splice(restantes.indexOf(mejor), 1);
    contados[mejor.categoria] = (contados[mejor.categoria] || 0) + 1;
    seleccion.push({
      id_persona: mejor.id_persona, categoria: mejor.categoria,
      orden: seleccion.length + 1,
      convocatorias_recientes: mejor.recientes,
      convocatorias_totales: mejor.totales,
      respuestas_previas: mejor.respondidas,
      porque: {
        deficit_del_segmento_al_entrar: detalle.deficit,
        aporte_a_la_brecha: Number(detalle.aporte.toFixed(4)),
        costo_fatiga: Number(detalle.fatiga.toFixed(4)),
        costo_equidad: Number(detalle.equidad.toFixed(4)),
        puntaje: Number(detalle.puntaje.toFixed(4)),
      },
    });
  }

  const elegidos = new Set(seleccion.map((p) => p.id_persona));
  elegibles.filter((c) => !elegidos.has(c.id_persona)).forEach((c) => {
    conteo.cuota_del_segmento_ya_cubierta =
      (conteo.cuota_del_segmento_ya_cubierta || 0) + 1;
    excluidos.push({
      id_persona: c.id_persona, categoria: c.categoria,
      motivo: 'cuota_del_segmento_ya_cubierta',
      explicacion: 'su segmento ya alcanzó el objetivo',
      convocatorias_recientes: c.recientes, convocatorias_totales: c.totales,
    });
  });

  const sinCubrir = {};
  Object.entries(objetivos.objetivos).forEach(([categoria, objetivo]) => {
    const falta = objetivo - (contados[categoria] || 0);
    if (falta > 0) sinCubrir[categoria] = falta;
  });

  const totalObjetivo = Object.values(objetivos.objetivos).reduce((s, n) => s + n, 0);
  const alcanzable = hayObjetivo
    ? Math.min(cantidad, totalObjetivo || cantidad) : cantidad;
  const factible = seleccion.length >= alcanzable && !Object.keys(sinCubrir).length;

  const salida = {
    encuesta: { id: encuesta.id, nombre: encuesta.nombre,
                panel_id: encuesta.panel_id, estado: encuesta.estado },
    metodo: 'optimizador', dimension, canal: consulta.canal || null,
    cantidad_pedida: cantidad, umbrales, pesos,
    brecha_disponible: hayObjetivo, objetivos: objetivos.objetivos,
    propuesta: seleccion, elegibles: elegibles.length, excluidos,
    resumen_exclusiones: Object.entries(conteo)
      .sort((a, b) => b[1] - a[1])
      .map(([motivo, personas]) => ({
        motivo, personas,
        explicacion: EXPLICACIONES_MUESTREO[motivo] || motivo,
      })),
    factible, sin_cubrir: factible ? {} : sinCubrir, convoca: false,
  };
  if (factible) { salida.alternativas = []; return salida; }
  if (topeVentana != null) { salida.alternativas = []; return salida; }

  salida.motivo = seleccion.length < cantidad
    ? `No se puede llenar la cuota pedida sin violar una restricción: hay `
      + `${elegibles.length} persona(s) elegibles y se pidieron ${cantidad}.`
    : `Se llegó al tamaño pedido pero quedaron categorías sin cubrir: no hay `
      + `elegibles suficientes en ${Object.keys(sinCubrir).sort().join(', ')}.`;
  salida.elige_el_sistema = false;
  salida.alternativas = alternativasDemo(
    encuestaId, consulta, umbrales, elegibles, seleccion, cantidad,
    objetivos, sinCubrir, hayObjetivo);
  return salida;
}

function comparaClaves(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

function alternativasDemo(encuestaId, consulta, umbrales, elegibles, seleccion,
                          cantidad, objetivos, sinCubrir, hayObjetivo) {
  const alternativas = [{
    opcion: 'reducir_el_tamano',
    descripcion: `Armar la muestra con ${seleccion.length} personas en vez de `
      + `${cantidad}, sin tocar los umbrales ni aceptar brecha.`,
    tamano: seleccion.length,
    cuesta: `${cantidad - seleccion.length} persona(s) menos de muestra`,
  }];

  const tope = umbrales.max_convocatorias_ventana;
  for (const paso of [1, 2, 3]) {
    const relajado = optimizarDemo(encuestaId, consulta, tope + paso);
    const suma = relajado.elegibles - elegibles.length;
    // Si mover el tope no hace elegible a nadie, nadie quedaba afuera por
    // fatiga: se dice una vez en vez de repetir tres «0 personas más».
    if (!suma) {
      alternativas.push({
        opcion: 'aflojar_la_fatiga',
        descripcion: 'Subir el tope de la ventana no cambia nada: nadie está '
          + 'quedando afuera por fatiga.',
        max_convocatorias_ventana: tope + paso,
        tamano: relajado.propuesta.length, elegibles: relajado.elegibles,
        sin_cubrir: relajado.sin_cubrir,
        cuesta: 'Nada, y tampoco aporta nada: el cuello de botella no es la fatiga.',
        alcanza: false,
      });
      break;
    }
    const alcanza = relajado.propuesta.length >= cantidad
      && !Object.keys(relajado.sin_cubrir).length;
    alternativas.push({
      opcion: 'aflojar_la_fatiga',
      descripcion: `Subir el tope de la ventana de ${tope} a ${tope + paso} convocatorias.`,
      max_convocatorias_ventana: tope + paso,
      tamano: relajado.propuesta.length, elegibles: relajado.elegibles,
      sin_cubrir: relajado.sin_cubrir,
      cuesta: `${suma} persona(s) más pasan a ser convocables, a costa de `
        + 'molestar más seguido a quienes ya venían siendo convocados.',
      alcanza,
    });
    if (alcanza) break;
  }

  if (hayObjetivo && Object.keys(sinCubrir).length) {
    const total = seleccion.length || 1;
    const desvio = Object.entries(objetivos.objetivos).reduce((suma, [categoria, objetivo]) =>
      suma + Math.abs(
        seleccion.filter((p) => p.categoria === categoria).length / total
        - objetivo / Math.max(1, cantidad)), 0) / 2;
    alternativas.push({
      opcion: 'aceptar_la_brecha',
      descripcion: 'Convocar igual y asumir que la muestra no calza con el '
        + 'universo de referencia.',
      sin_cubrir: sinCubrir, disimilitud: Number(desvio.toFixed(4)),
      cuesta: `La muestra queda a ${(desvio * 100).toFixed(1)} puntos de `
        + 'disimilitud del universo: habría que mover esa fracción de categoría '
        + 'para que calce.',
    });
  }
  return alternativas;
}

async function compararDemo(encuestaId, consulta) {
  // Por la misma puerta que usa la pantalla: así los dos métodos se comparan
  // sobre exactamente lo mismo, sin una segunda implementación de las reglas
  // que se pueda separar de la primera.
  const porReglas = await responder('POST', `/encuestas/${encuestaId}/muestreo`, {
    dimension: consulta.dimension || 'sexo',
    cantidad: Number(consulta.cantidad) || 100,
  });
  const optimizada = optimizarDemo(encuestaId, consulta);
  const idsReglas = new Set(porReglas.propuesta.map((p) => p.id_persona));
  const idsOptimo = new Set(optimizada.propuesta.map((p) => p.id_persona));

  const porCategoria = (propuesta) => {
    const salida = {};
    propuesta.forEach((p) => { salida[p.categoria] = (salida[p.categoria] || 0) + 1; });
    return salida;
  };
  const fatigaMedia = (propuesta) => (propuesta.length
    ? Number((propuesta.reduce((s, p) => s + p.convocatorias_recientes, 0)
      / propuesta.length).toFixed(3)) : 0);

  return {
    encuesta_id: encuestaId, dimension: consulta.dimension || 'sexo',
    cantidad_pedida: Number(consulta.cantidad) || 100,
    reglas: { metodo: 'reglas (R3.1)', personas: idsReglas.size,
              por_categoria: porCategoria(porReglas.propuesta),
              fatiga_media: fatigaMedia(porReglas.propuesta) },
    optimizador: { metodo: 'optimizador (R4.2)', personas: idsOptimo.size,
                   por_categoria: porCategoria(optimizada.propuesta),
                   fatiga_media: fatigaMedia(optimizada.propuesta),
                   factible: optimizada.factible },
    en_las_dos: [...idsReglas].filter((i) => idsOptimo.has(i)).length,
    solo_en_reglas: [...idsReglas].filter((i) => !idsOptimo.has(i)).sort(),
    solo_en_optimizador: [...idsOptimo].filter((i) => !idsReglas.has(i)).sort(),
    coinciden: idsReglas.size === idsOptimo.size
      && [...idsReglas].every((i) => idsOptimo.has(i)),
  };
}

/* ══════════════════════════════════════════════════════════════════
   Fase 2 — implementaciones del demo

   El motor de verdad hace embeddings, un cross-encoder y una llamada a
   Claude. Acá no hay red: la "recuperación" es solapamiento de palabras y la
   "verificación" es un léxico de negación. La FORMA de la respuesta es la
   misma —ranking, evidencia con procedencia, excluidos, degradaciones,
   diagnóstico y estrategia de puente— porque eso es lo que la pantalla tiene
   que poder mostrar. Los números no significan nada.
   ══════════════════════════════════════════════════════════════════ */

const ROLES_APP = ['admin', 'operaciones', 'analista', 'dpo'];

const NEGADORES = ['no', 'nunca', 'jamas', 'jamás', 'tampoco', 'ni', 'nada'];
const RECHAZO = ['odio', 'detesto', 'evito', 'disgusta', 'aburre', 'horrible', 'pesimo', 'pésimo'];
const VACIAS = ['de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'que', 'quien', 'quienes',
  'a', 'al', 'y', 'o', 'en', 'con', 'por', 'para', 'se', 'su', 'sus', 'lo', 'le', 'les',
  'me', 'mi', 'gente', 'personas', 'persona', 'es', 'son', 'esta', 'estan', 'hay'];

const sinTildes = (s) => String(s || '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase();
const fichas = (texto) => sinTildes(texto).match(/[a-z0-9ñ]+/g) || [];
const fichasUtiles = (texto) => new Set(fichas(texto).filter((p) => p.length > 2 && !VACIAS.includes(p)));
const esNegativo = (texto) => {
  const palabras = fichas(texto);
  return palabras.some((p) => NEGADORES.includes(p) || RECHAZO.includes(p));
};

/* Espejo de `accion_usuario` (bóveda, migración 0015). La etiqueta viaja con
   cada fila porque la pantalla la lee de ahí y no de un diccionario propio. */
const ACCIONES_USUARIO = {
  alta: 'Alta',
  cambio_rol: 'Cambio de rol',
  actualizacion: 'Actualización',
  desactivacion: 'Desactivación',
  reactivacion: 'Reactivación',
  enlace_acceso: 'Enlace de acceso',
};

function auditarUsuario(accion, usuario, rolAnterior, rolNuevo, detalle = {}) {
  bd.auditoriaUsuarios.push({
    id: siguiente('auditoria'), accion,
    accion_etiqueta: ACCIONES_USUARIO[accion] || accion,
    uid_objetivo: usuario.uid,
    email_objetivo: usuario.email, rol_anterior: rolAnterior, rol_nuevo: rolNuevo,
    actor_uid: 'demo', actor_email: 'demo@equipos.com.uy',
    detalle, creado_en: ahora(),
  });
}

/* El enlace para fijar la clave. Lo arman el alta y la regeneración: es el
   mismo bloque, y el `motivo` es lo único que los distingue. */
function accesoDemo(email, motivo) {
  return {
    metodo: 'restablecimiento',
    motivo,
    link: 'https://gestion-paneles.firebaseapp.com/__/auth/action?modo=demo&email='
      + encodeURIComponent(email),
    mostrar_una_vez: true,
    advertencia: 'Este enlace no queda guardado en ningún lado. Pasáselo a la '
      + 'persona por un canal privado; si se pierde, se genera otro desde el padrón.',
  };
}

/* R-ALE (D89) — el sorteo de la demo: un hash determinístico de
   `id_persona + semilla` (el servidor usa md5; acá alcanza con que la misma
   semilla dé el mismo orden). */
function claveDeSorteoDemo(idPersona, semilla) {
  let h = 2166136261;
  for (const c of `${idPersona}${semilla}`) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0') + idPersona;
}
const sortearDemo = (ids, semilla) => [...ids].sort(
  (a, b) => claveDeSorteoDemo(a, semilla).localeCompare(claveDeSorteoDemo(b, semilla)));
const semillaNuevaDemo = () => Math.random().toString(16).slice(2, 14);

/* Los criterios demográficos se resuelven sobre la bóveda del demo. */
function cumpleDemografico(persona, criterio) {
  if (criterio.dimension === 'participacion') {
    // R-PAR.1 — lo mismo que `demografia._condicion_participacion`.
    const ventana = criterio.ventana || { tipo: 'siempre' };
    const enVentana = (fecha) => {
      if (!fecha) return false;
      const dia = String(fecha).slice(0, 10);
      if (ventana.tipo === 'meses') {
        const limite = new Date();
        limite.setMonth(limite.getMonth() - Number(ventana.meses));
        return dia >= limite.toISOString().slice(0, 10);
      }
      if (ventana.tipo === 'entre') return dia >= ventana.desde && dia <= ventana.hasta;
      return true;
    };
    const veces = bd.participaciones.filter((p) => p.id_persona === persona.id_persona
      && (criterio.relacion === 'respondio'
        ? p.respondio && enVentana(bd.encuestas.find((e) => e.id === p.encuesta_id)?.fecha_campo)
        : enVentana(p.convocado_en || p.respondio_en))).length;
    const minimo = Number(criterio.veces || 1);
    return criterio.operador === 'not_in' ? veces < minimo : veces >= minimo;
  }
  if (criterio.dimension === 'encuesta') {
    // R-AU.1 — en la audiencia (convocado) o respondió, para incluir o excluir.
    const fila = bd.participaciones.find((p) => p.encuesta_id === Number(criterio.valor)
      && p.id_persona === persona.id_persona);
    const tiene = !!fila && (criterio.relacion === 'respondio' ? fila.respondio
      : fila.convocado !== false);
    return criterio.operador === 'not_in' ? !tiene : tiene;
  }
  const valores = {
    sexo: persona.sexo, localidad: persona.localidad,
    tramo_etario: tramoEtario(persona.fecha_nacimiento),
    edad: persona.fecha_nacimiento
      ? Math.floor((Date.now() - new Date(persona.fecha_nacimiento).getTime()) / 31557600000)
      : null,
  };
  const actual = valores[criterio.dimension];
  const esperado = criterio.valor;
  switch (criterio.operador || 'eq') {
    case 'ne': return actual !== esperado;
    case 'in': return (esperado || []).includes(actual);
    case 'not_in': return !(esperado || []).includes(actual);
    case 'contiene': return String(actual || '').toLowerCase().includes(String(esperado).toLowerCase());
    case 'lt': return Number(actual) < Number(esperado);
    case 'lte': return Number(actual) <= Number(esperado);
    case 'gt': return Number(actual) > Number(esperado);
    case 'gte': return Number(actual) >= Number(esperado);
    default: return String(actual) === String(esperado);
  }
}

function correrConsulta(cuerpo) {
  const arranque = performance.now();
  const criterios = (cuerpo.criterios || []).map((c, orden) => (
    typeof c === 'string'
      ? { tipo: 'semantico', texto: c, peso: 1, duro: false, etiqueta: c, orden }
      : {
          ...c, orden, peso: Number(c.peso) || 1,
          tipo: c.tipo || (c.dimension ? 'demografico' : 'semantico'),
          etiqueta: c.etiqueta || c.texto || `${c.dimension} ${c.operador || 'eq'} ${c.valor}`,
          duro: c.tipo === 'demografico' || !!c.dimension ? true : !!c.duro,
        }
  ));
  if (!criterios.length) throw new ErrorDemo('La consulta necesita al menos un criterio.', 400);

  const modo = cuerpo.modo === 'laxo' ? 'laxo' : 'estricto';
  const umbral = cuerpo.umbral_distancia == null ? 0.55 : Number(cuerpo.umbral_distancia);
  const demograficos = criterios.filter((c) => c.tipo === 'demografico');
  const semanticos = criterios.filter((c) => c.tipo === 'semantico');
  const panelId = cuerpo.panel_id ? Number(cuerpo.panel_id) : null;
  const etapas = [];
  const marca = (etapa, desde, datos) => etapas.push({
    etapa, ms: Number((performance.now() - desde).toFixed(1)), ...datos,
  });

  /* Segmento: membresía + criterios demográficos. Todo del lado bóveda. */
  const enSegmento = (persona) => (
    (!panelId || bd.membresias.some((m) => m.panel_id === panelId
      && m.id_persona === persona.id_persona && m.estado === 'activo'))
    && demograficos.every((c) => cumpleDemografico(persona, c))
  );

  /* ── Consulta puramente demográfica: no se toca el store semántico ── */
  if (!semanticos.length) {
    const desde = performance.now();
    const items = bd.personas.filter((p) => enSegmento(p)
      && (!cuerpo.finalidad || vigente(p.id_persona, cuerpo.finalidad)))
      // SC2 — seudónimo, como el semántico: el nombre sale con «Ver quiénes son».
      .map((p) => ({
        id_persona: p.id_persona,
        sexo: p.sexo, localidad: p.localidad,
        tramo_etario: tramoEtario(p.fecha_nacimiento),
      }));
    marca('consulta_demografica', desde, { personas: items.length });
    // R-ALE.1 — un sorteo con semilla, paginado: nunca las primeras por nombre.
    const semilla = cuerpo.semilla || semillaNuevaDemo();
    const limite = Number(cuerpo.limite) || 50;
    const pagina = Number(cuerpo.pagina) || 1;
    const porId = Object.fromEntries(items.map((i) => [i.id_persona, i]));
    const sorteados = sortearDemo(Object.keys(porId), semilla).map((id) => porId[id]);
    return {
      tipo: 'demografica', store: 'boveda', abrio_semantica: false, modo, seudonimo: true,
      criterios, panel_id: panelId, finalidad_exigida: cuerpo.finalidad || null,
      total: items.length, items: sorteados.slice((pagina - 1) * limite, pagina * limite),
      seleccion: { modo: 'aleatorio', semilla },
      paginacion: { pagina, por_pagina: limite, total: items.length,
                    paginas: Math.max(1, Math.ceil(items.length / limite)) },
      excluidos: [], degradaciones: [],
      puente: {
        estrategia: null,
        motivo: 'La consulta no tiene criterios semánticos: se resuelve entera en '
          + 'la bóveda y no se abre conexión al store semántico.',
      },
      diagnostico: {
        ms_total: Number((performance.now() - arranque).toFixed(1)),
        etapas, abrio_semantica: false,
      },
    };
  }

  /* ── Con parte semántica ── */
  const habilitadas = new Set(bd.personas
    .filter((p) => enSegmento(p) && vigente(p.id_persona, 'uso_semantico'))
    .map((p) => p.id_persona));
  const desdeSegmento = performance.now();
  marca('segmento_boveda', desdeSegmento, {
    personas: habilitadas.size, finalidad: 'uso_semantico',
  });

  const estrategia = cuerpo.estrategia_puente
    || (demograficos.length ? 'demografico_primero' : 'semantico_primero');
  const motivo = cuerpo.estrategia_puente
    ? 'Estrategia forzada en la consulta.'
    : (demograficos.length
      ? `El segmento demográfico tiene ${habilitadas.size} personas: es más selectivo `
        + 'que el corpus, así que se filtra en la bóveda y se le pasan los id_persona '
        + 'al store semántico.'
      : 'No hay criterios demográficos: no hay segmento local con el que recortar '
        + 'antes del recall.');

  const porCriterio = {};
  semanticos.forEach((criterio) => {
    const delCriterio = fichasUtiles(criterio.texto);
    const desdeRecall = performance.now();
    const pool = bd.semantica.respuestas.map((r) => {
      const individuo = bd.semantica.individuos.find((i) => i.id === r.individuo_id);
      const pregunta = bd.semantica.preguntas.find((q) => q.id === r.pregunta_id);
      const cuestionario = bd.semantica.cuestionarios.find((c) => c.id === pregunta?.cuestionario_id);
      const propias = fichasUtiles(r.texto_embebido);
      const comunes = [...delCriterio].filter((p) => propias.has(p)).length;
      const solapamiento = delCriterio.size ? comunes / delCriterio.size : 0;
      return {
        id_persona: individuo?.id_persona,
        respuesta_id: r.individuo_id * 1000 + r.pregunta_id,
        valor_texto: r.valor_texto, texto_embebido: r.texto_embebido,
        estudio: cuestionario?.nombre || null, ref_estudio: cuestionario?.ref_estudio || null,
        fecha_campo: cuestionario?.fecha_campo || null,
        pregunta_codigo: pregunta?.codigo || null, pregunta_texto: pregunta?.texto || null,
        solapamiento,
        distancia: Number((1 - solapamiento).toFixed(4)),
      };
    }).filter((c) => c.solapamiento > 0);
    marca('recall', desdeRecall, { criterio: criterio.etiqueta, crudos: pool.length });

    /* Gate: quien no tiene uso_semantico vigente no llega a ser candidato. */
    const desdeGate = performance.now();
    const delRecall = [...new Set(pool.map((c) => c.id_persona))];
    const habilitado = pool.filter((c) => habilitadas.has(c.id_persona));
    marca('gate_consentimiento', desdeGate, {
      criterio: criterio.etiqueta, personas_evaluadas: delRecall.length,
      personas_descartadas: delRecall.filter((id) => !habilitadas.has(id)).length,
    });

    /* Reranking: solapamiento con castigo de polaridad. */
    const desdeRerank = performance.now();
    habilitado.forEach((c) => {
      c.relevancia = Math.max(0, Math.min(1,
        c.solapamiento - (esNegativo(c.texto_embebido) && !esNegativo(criterio.texto) ? 2 : 0)));
    });
    marca('reranking', desdeRerank, {
      criterio: criterio.etiqueta, aplicado: true, proveedor: 'lexico (demo)',
      entrada: habilitado.length,
    });

    /* Agrupación por individuo: hasta tres evidencias, para poder ver la
       contradicción aunque no sea la mejor evidencia de la persona. */
    const desdeColapso = performance.now();
    const grupos = {};
    habilitado.sort((a, b) => b.relevancia - a.relevancia || a.respuesta_id - b.respuesta_id);
    habilitado.forEach((c) => {
      grupos[c.id_persona] = grupos[c.id_persona] || [];
      if (grupos[c.id_persona].length < 3) grupos[c.id_persona].push(c);
    });
    const ordenados = Object.entries(grupos)
      .sort((a, b) => b[1][0].relevancia - a[1][0].relevancia)
      .slice(0, Number(cuerpo.top_k) || 25);
    marca('colapso', desdeColapso, {
      criterio: criterio.etiqueta, individuos: Object.keys(grupos).length,
      top_k: ordenados.length,
    });

    /* Verificación. */
    const desdeVerificacion = performance.now();
    const hallazgos = {};
    ordenados.forEach(([idPersona, evidencias]) => {
      const juicios = evidencias.map((c) => {
        if (esNegativo(c.texto_embebido) && !esNegativo(criterio.texto)) {
          return { veredicto: 'no_cumple', razon: 'La respuesta niega o rechaza lo que pide el criterio.' };
        }
        if (c.solapamiento >= 0.34) {
          return { veredicto: 'cumple', razon: 'La respuesta afirma el tema que pide el criterio.' };
        }
        return { veredicto: 'dudoso', razon: 'La respuesta toca el tema pero no alcanza para decidir.' };
      });
      let indice = juicios.findIndex((j) => j.veredicto === 'no_cumple');
      if (indice < 0) indice = juicios.findIndex((j) => j.veredicto === 'cumple');
      if (indice < 0) indice = 0;
      hallazgos[idPersona] = {
        criterio: criterio.etiqueta, orden: criterio.orden,
        puntaje: Number(evidencias[indice].relevancia.toFixed(4)),
        distancia: evidencias[indice].distancia,
        relevancia: Number(evidencias[indice].relevancia.toFixed(4)),
        veredicto: juicios[indice].veredicto, razon: juicios[indice].razon,
        aviso_polaridad: false,
        evidencia: evidencias[indice],
      };
    });
    marca('verificacion', desdeVerificacion, {
      criterio: criterio.etiqueta, aplicada: true, proveedor: 'lexico (demo)',
      evidencias_verificadas: ordenados.reduce((s, [, e]) => s + e.length, 0),
      individuos: ordenados.length,
      cumple: Object.values(hallazgos).filter((h) => h.veredicto === 'cumple').length,
      no_cumple: Object.values(hallazgos).filter((h) => h.veredicto === 'no_cumple').length,
      dudoso: Object.values(hallazgos).filter((h) => h.veredicto === 'dudoso').length,
    });
    porCriterio[criterio.orden] = hallazgos;
  });

  /* Combinación. */
  const desdeCombinar = performance.now();
  const universo = new Set(Object.values(porCriterio).flatMap((h) => Object.keys(h)));
  const items = [];
  const excluidos = [];
  universo.forEach((idPersona) => {
    const detalle = demograficos.map((c) => ({
      criterio: c.etiqueta, tipo: 'demografico', puntaje: 1, peso: c.peso,
      veredicto: 'cumple', razon: 'Filtro demográfico aplicado en la bóveda.',
      evidencia: null,
    }));
    let excluir = null;
    semanticos.forEach((c) => {
      const hallazgo = porCriterio[c.orden]?.[idPersona];
      if (!hallazgo) {
        detalle.push({
          criterio: c.etiqueta, tipo: 'semantico', puntaje: 0, peso: c.peso,
          veredicto: 'sin_evidencia',
          razon: 'No hay ninguna respuesta suya cerca de este criterio.',
          evidencia: null,
        });
        if (c.duro || modo === 'estricto') {
          excluir = excluir || { criterio: c.etiqueta, motivo: 'sin_evidencia' };
        }
        return;
      }
      let puntaje = hallazgo.puntaje;
      if (hallazgo.veredicto === 'no_cumple') {
        puntaje = 0;
        excluir = excluir || {
          criterio: c.etiqueta, motivo: 'no_cumple',
          evidencia: hallazgo.evidencia.valor_texto,
        };
      } else if (hallazgo.veredicto === 'dudoso' && (c.duro || modo === 'estricto')) {
        excluir = excluir || { criterio: c.etiqueta, motivo: 'dudoso' };
      }
      detalle.push({ ...hallazgo, tipo: 'semantico', peso: c.peso, puntaje });
    });

    if (excluir) { excluidos.push({ id_persona: idPersona, ...excluir }); return; }

    const pesos = detalle.reduce((s, d) => s + d.peso, 0) || 1;
    const combinado = detalle.reduce((s, d) => s + d.puntaje * d.peso, 0) / pesos;
    const distancias = detalle.map((d) => d.distancia).filter((d) => d != null);
    const mejorDistancia = distancias.length ? Math.min(...distancias) : null;
    const penalizado = detalle.some((d) => d.tipo === 'semantico'
      && ['sin_evidencia', 'dudoso'].includes(d.veredicto));
    items.push({
      id_persona: idPersona,
      puntaje: Number(combinado.toFixed(4)),
      confianza: (penalizado || (mejorDistancia != null && mejorDistancia > umbral))
        ? 'baja' : 'alta',
      mejor_distancia: mejorDistancia,
      penalizado,
      criterios: detalle,
      evidencias: detalle.map((d) => d.evidencia).filter(Boolean),
    });
  });
  items.sort((a, b) => b.puntaje - a.puntaje || a.id_persona.localeCompare(b.id_persona));
  marca('combinacion', desdeCombinar, {
    modo, candidatos: items.length + excluidos.length, excluidos: excluidos.length,
  });
  // R-ALE.2 — aleatorio entre los que cumplen: un sorteo del pool, verificado
  // en ese orden, reemplazando a quien no cumple.
  let seleccion = { modo: 'ranking', semilla: null };
  let mostrados = items.slice(0, Number(cuerpo.limite) || 50);
  if (cuerpo.seleccion === 'aleatorio') {
    const semilla = cuerpo.semilla || semillaNuevaDemo();
    const limite = Number(cuerpo.limite) || 50;
    const cumplen = new Set(items.filter((i) => i.criterios.every(
      (d) => d.tipo !== 'semantico' || d.veredicto === 'cumple')).map((i) => i.id_persona));
    const pool = sortearDemo([...cumplen, ...excluidos.map((e) => e.id_persona)], semilla);
    const elegidos = [];
    let verificadas = 0;
    for (const id of pool) {
      if (elegidos.length >= limite) break;
      verificadas += 1;
      if (cumplen.has(id)) elegidos.push(id);
    }
    mostrados = elegidos.map((id, n) => ({ ...items.find((i) => i.id_persona === id), sorteo: n + 1 }));
    seleccion = { modo: 'aleatorio', semilla, pool: pool.length, sorteadas: verificadas,
                  verificadas, reemplazadas: verificadas - elegidos.length, sin_verificar: 0,
                  quedaron: elegidos.length, pedidas: limite,
                  avisos: elegidos.length < limite
                    ? [`Solo hay ${elegidos.length} persona(s) que cumplen: se pidieron ${limite} `
                       + 'y el pool se agotó.'] : [] };
  }

  return {
    tipo: demograficos.length ? 'mixta' : 'semantica',
    modo, panel_id: panelId, criterios,
    parametros: {
      top_n: Number(cuerpo.top_n) || 200, top_k: Number(cuerpo.top_k) || 25,
      umbral_distancia: umbral,
    },
    puente: {
      estrategia, motivo, personas_en_segmento: habilitadas.size, gate: 'uso_semantico',
    },
    total: seleccion.modo === 'aleatorio' ? mostrados.length : items.length,
    items: mostrados,
    seleccion,
    excluidos,
    degradaciones: [{
      etapa: 'modo_demo',
      proveedor: 'demo',
      motivo: 'El modo demo no tiene embeddings, cross-encoder ni API de Claude.',
      consecuencia: 'La recuperación es por solapamiento de palabras y la '
        + 'verificación por un léxico de negación. La forma del resultado es la '
        + 'misma; los números no significan nada.',
    }],
    diagnostico: {
      ms_total: Number((performance.now() - arranque).toFixed(1)),
      etapas, abrio_semantica: true,
      reranker: 'lexico (demo)', verificador: 'lexico (demo)',
    },
  };
}

function objetivoDemo(panelId) {
  const propios = bd.objetivos.filter((o) => o.panel_id === panelId);
  const dimensiones = {};
  propios.forEach((o) => {
    dimensiones[o.dimension] = dimensiones[o.dimension] || {};
    dimensiones[o.dimension][o.categoria] = o.proporcion_objetivo;
  });
  return { panel_id: panelId, dimensiones, items: propios };
}

const DIMENSIONES_DEMO = {
  sexo: (p) => p.sexo,
  tramo_etario: (p) => tramoEtario(p.fecha_nacimiento),
  localidad: (p) => p.localidad,
};

function miembrosDe(panelId, estado = 'activo') {
  return bd.membresias
    .filter((m) => m.panel_id === panelId && (!estado || m.estado === estado))
    .map((m) => bd.personas.find((p) => p.id_persona === m.id_persona))
    .filter(Boolean);
}

/* R-ORG.2 — los dos ámbitos nuevos usan el mismo cálculo con otro conjunto
   de personas. Una carga no admite objetivo (R-ORG.3). */
function composicionDeAmbitoDemo(consulta) {
  const ambito = consulta.ambito || 'panel';
  if (ambito === 'panel') {
    const salida = composicionDemo(Number(consulta.panel_id), consulta);
    const panel = bd.paneles.find((p) => p.id === Number(consulta.panel_id));
    return { ...salida, ambito: { tipo: 'panel', id: panel.id, nombre: panel.nombre },
             objetivo_admitido: true, avisos: [] };
  }
  if (ambito === 'todos') {
    const salida = composicionDemo(null, consulta, {
      personas: bd.personas, objetivos: objetivoDemo('todos').dimensiones });
    return {
      ...salida,
      ambito: { tipo: 'todos', id: null, nombre: 'Todos los panelistas',
                descripcion: 'La bóveda entera, con y sin panel.' },
      objetivo_admitido: true,
      sin_panel: bd.personas.filter((p) => !bd.membresias.some(
        (m) => m.id_persona === p.id_persona && m.estado === 'activo')).length,
      avisos: salida.objetivo_cargado ? ['Este universo de referencia es el de la bóveda '
        + 'entera —todas las personas, con y sin panel—, no el de un panel. Un objetivo '
        + 'del panel nacional y uno del total de la bóveda son comparaciones distintas.'] : [],
    };
  }
  if (ambito === 'encuesta') return composicionDeEncuestaDemo(consulta);
  const carga = bd.cargas.find((c) => c.id === Number(consulta.carga_id));
  if (!carga) throw new ErrorDemo('No existe la carga.', 404);
  // D94 · R-INC.6 — quiénes sumó la carga: sin los que ya estaban.
  const ids = new Set(bd.vinculos.filter((v) => v.carga_id === carga.id
    && v.origen !== 'repetida').map((v) => v.id_persona));
  const salida = composicionDemo(null, consulta, {
    personas: bd.personas.filter((p) => ids.has(p.id_persona)), objetivos: {},
    motivo: 'Una carga no tiene universo de referencia: es un hecho del pasado —lo que '
      + 'entró, entró— y no algo que se corrija reclutando. La composición es descriptiva '
      + 'y la brecha no está disponible.' });
  return {
    ...salida,
    ambito: { tipo: 'carga', id: carga.id, nombre: carga.nombre,
              fecha_estudio: carga.fecha_estudio || null,
              publico_objetivo: carga.publico_objetivo || null,
              tipo_datos_origen_etiqueta: datosDeOrigen(carga).tipo_datos_origen_etiqueta,
              modo_relevamiento_etiqueta: datosDeOrigen(carga).modo_relevamiento_etiqueta,
              creado_en: carga.creado_en },
    objetivo_admitido: false,
    avisos: ['Muestra quiénes sumó esta carga. Para la encuesta completa, elegí el ámbito '
      + '"una encuesta".',
      'La composición de una carga muestra cómo está hoy ese grupo, no un registro '
      + 'fiel de lo que se cargó: quien se dio de baja ya no aparece. Y cuenta solo a las '
      + 'personas vinculadas desde que el sistema registra de qué carga viene cada una.'],
  };
}

/* R-EU.11 — respondentes al lado de convocados, con la tasa de respuesta de
   cada segmento. Sin audiencia, solo respondentes. */
function composicionDeEncuestaDemo(consulta) {
  const encuesta = bd.encuestas.find((e) => e.id === Number(consulta.encuesta_id));
  if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);
  const suyas = bd.participaciones.filter((p) => p.encuesta_id === encuesta.id);
  const personasDe = (lista) => lista.map((p) => bd.personas.find((x) => x.id_persona === p.id_persona))
    .filter(Boolean);
  const respondentes = personasDe(suyas.filter((p) => p.respondio));
  const convocadas = suyas.filter((p) => p.convocado !== false);
  const conAudiencia = convocadas.length > 0;
  const motivo = 'Una encuesta no tiene universo de referencia: se compara contra su propia '
    + 'convocatoria (columnas de convocados y tasa de respuesta).';
  const salida = composicionDemo(null, consulta, { personas: respondentes, objetivos: {}, motivo });
  if (conAudiencia) {
    salida.dimensiones.forEach((d) => {
      const leer = DIMENSIONES_DEMO[d.dimension];
      const contar = (lista) => {
        const n = {};
        personasDe(lista).forEach((p) => {
          const c = leer(p) || '(sin dato)';
          n[c] = (n[c] || 0) + 1;
        });
        return n;
      };
      const deConvocados = contar(convocadas);
      const respondieronConvocados = contar(convocadas.filter((p) => p.respondio));
      const conDato = Object.entries(deConvocados).filter(([c]) => c !== '(sin dato)')
        .reduce((t, [, n]) => t + n, 0);
      Object.keys(deConvocados).filter((c) => c !== '(sin dato)'
        && !d.categorias.some((x) => x.categoria === c)).forEach((categoria) => {
        d.categorias.push({ categoria, observados: 0, proporcion_observada: 0,
                            proporcion_objetivo: null, brecha: null, faltan: null });
      });
      d.categorias.forEach((c) => {
        c.convocados = deConvocados[c.categoria] || 0;
        c.proporcion_convocados = conDato ? c.convocados / conDato : 0;
        c.respondieron_convocados = c.convocados ? (respondieronConvocados[c.categoria] || 0) : null;
        c.tasa_respuesta = c.convocados ? c.respondieron_convocados / c.convocados : null;
      });
      d.categorias.sort((a, b) => a.categoria.localeCompare(b.categoria));
    });
  }
  return {
    ...salida,
    ambito: { tipo: 'encuesta', id: encuesta.id, nombre: encuesta.nombre,
              encuesta_tipo: encuesta.tipo, estado: encuesta.estado,
              fecha_estudio: encuesta.fecha_campo, publico_objetivo: encuesta.publico_objetivo },
    objetivo_admitido: false, objetivo_cargado: false,
    convocados: convocadas.length, con_audiencia: conAudiencia,
    tasa_respuesta: conAudiencia
      ? convocadas.filter((p) => p.respondio).length / convocadas.length : null,
    avisos: [conAudiencia
      ? 'La tasa de respuesta de cada segmento es respondentes ÷ convocados de ese segmento: '
        + 'es el sesgo de no respuesta, y dice a quién hay que sobreconvocar en el próximo '
        + 'estudio. Quien respondió sin haber sido convocado cuenta como respondente, no como '
        + 'convocado.'
      : 'Esta encuesta no tiene audiencia —no se convocó a nadie desde el sistema—: se '
        + 'muestran solo sus respondentes.'],
  };
}

function composicionDemo(panelId, consulta, otro = null) {
  const panel = otro ? null : bd.paneles.find((p) => p.id === panelId);
  if (!otro && !panel) throw new ErrorDemo('No existe el panel.', 404);
  const estado = consulta.estado || 'activo';
  const miembros = otro ? otro.personas : miembrosDe(panelId, estado);
  const objetivos = otro ? otro.objetivos : objetivoDemo(panelId).dimensiones;
  const pedidas = consulta.dimensiones
    ? consulta.dimensiones.split(',').map((d) => d.trim()).filter(Boolean)
    : Object.keys(DIMENSIONES_DEMO);

  const salida = {
    panel_id: panelId, estado_membresia: estado, miembros: miembros.length,
    objetivo_cargado: Object.keys(objetivos).length > 0,
    dimensiones: pedidas.map((dimension) => {
      const leer = DIMENSIONES_DEMO[dimension];
      if (!leer) throw new ErrorDemo(`Dimensión desconocida: ${dimension}.`, 400);
      const observados = {};
      miembros.forEach((p) => {
        const categoria = leer(p) || '(sin dato)';
        observados[categoria] = (observados[categoria] || 0) + 1;
      });
      const delObjetivo = objetivos[dimension] || {};
      const hay = Object.keys(delObjetivo).length > 0;
      const categorias = [...new Set([...Object.keys(observados), ...Object.keys(delObjetivo)])]
        .sort()
        .map((categoria) => {
          const n = observados[categoria] || 0;
          const proporcion = miembros.length ? n / miembros.length : 0;
          const fila = {
            categoria, observados: n,
            proporcion_observada: Number(proporcion.toFixed(4)),
            proporcion_objetivo: null, brecha: null, faltan: null,
          };
          if (hay && categoria in delObjetivo) {
            const objetivo = delObjetivo[categoria];
            const esperados = Math.round(objetivo * miembros.length);
            Object.assign(fila, {
              proporcion_objetivo: Number(objetivo.toFixed(4)),
              brecha: Number((proporcion - objetivo).toFixed(4)),
              faltan: Math.max(0, esperados - n),
              sobran: Math.max(0, n - esperados),
              esperados,
            });
          }
          return fila;
        });
      return {
        dimension, brecha_disponible: hay,
        motivo_sin_brecha: hay ? null
          : otro?.motivo || `No hay universo de referencia cargado para «${dimension}»: la composición `
            + 'es descriptiva y la brecha no se puede calcular.',
        categorias,
        disimilitud: hay
          ? Number((categorias.reduce((s, c) => s + Math.abs(c.brecha || 0), 0) / 2).toFixed(4))
          : null,
      };
    }),
  };

  if (consulta.cruce) {
    const [a, b] = consulta.cruce.split(',').map((d) => d.trim());
    if (!DIMENSIONES_DEMO[a] || !DIMENSIONES_DEMO[b] || a === b) {
      throw new ErrorDemo('El cruce necesita dos dimensiones distintas y conocidas.', 400);
    }
    const celdas = {};
    miembros.forEach((p) => {
      const clave = `${DIMENSIONES_DEMO[a](p) || '(sin dato)'}|${DIMENSIONES_DEMO[b](p) || '(sin dato)'}`;
      celdas[clave] = (celdas[clave] || 0) + 1;
    });
    salida.cruce = {
      panel_id: panelId, dimensiones: [a, b], miembros: miembros.length,
      brecha_disponible: false,
      motivo_sin_brecha: 'El universo de referencia se carga por dimensión '
        + '(marginales), no por celda cruzada: el cruce es descriptivo.',
      celdas: Object.entries(celdas).map(([clave, n]) => {
        const [va, vb] = clave.split('|');
        return {
          [a]: va, [b]: vb, observados: n,
          proporcion_observada: miembros.length ? Number((n / miembros.length).toFixed(4)) : 0,
        };
      }),
    };
    salida.cruce.tabla = tablaDeCruceDemo(salida.cruce.celdas, a, b,
                                          Number(consulta.base_chica) || 30);
  }
  salida.vistas_de_cruce = { n: 'Cantidad (N)', columna: '% de columna', fila: '% de fila',
                             total: '% del total' };
  return salida;
}

/* R-CON.3 (D102) — la composición del resultado de una consulta, como
   `composicion.composicion_de_consulta`: sin criterios semánticos, segmento,
   muestra (la página del sorteo con esa semilla) y diferencia; con
   `ids_persona`, la composición de esa gente. */
function composicionDeConsultaDemo(cuerpo) {
  const dimensiones = (cuerpo.dimensiones || Object.keys(DIMENSIONES_DEMO))
    .filter((d) => DIMENSIONES_DEMO[d]);
  const umbral = cuerpo.umbral_pp == null ? 5 : Number(cuerpo.umbral_pp);
  const contar = (gente, d) => {
    const cuenta = {};
    let sinDato = 0;
    gente.forEach((p) => {
      const v = DIMENSIONES_DEMO[d](p);
      if (v == null || v === '') sinDato += 1;
      else cuenta[v] = (cuenta[v] || 0) + 1;
    });
    return { cuenta, sinDato };
  };
  const cruceDe = (gente) => {
    if (!cuerpo.cruce) return null;
    const [a, b] = String(cuerpo.cruce).split(',');
    const celdas = {};
    gente.forEach((p) => {
      const k = `${DIMENSIONES_DEMO[a](p) || '(sin dato)'}|${DIMENSIONES_DEMO[b](p) || '(sin dato)'}`;
      celdas[k] = (celdas[k] || 0) + 1;
    });
    const lista = Object.entries(celdas).map(([k, n]) => {
      const [va, vb] = k.split('|');
      return { [a]: va, [b]: vb, observados: n };
    });
    return { dimensiones: [a, b], miembros: gente.length, brecha_disponible: false,
             motivo_sin_brecha: 'El cruce es descriptivo.', celdas: lista,
             tabla: tablaDeCruceDemo(lista, a, b) };
  };
  const vistas = { n: 'Cantidad (N)', columna: '% de columna', fila: '% de fila',
                   total: '% del total' };
  const persona = (id) => bd.personas.find((x) => x.id_persona === id);
  if (cuerpo.ids_persona) {
    const gente = cuerpo.ids_persona.map(persona).filter(Boolean);
    return {
      ambito: { tipo: 'consulta', nombre: 'Resultado de la consulta', semantica: true },
      objetivo_admitido: false, objetivo_cargado: false, miembros: gente.length,
      dimensiones: dimensiones.map((d) => {
        const { cuenta, sinDato } = contar(gente, d);
        return { dimension: d, sin_dato: sinDato, categorias: Object.entries(cuenta)
          .map(([categoria, n]) => ({ categoria, observados: n,
            proporcion_observada: Number((n / (gente.length - sinDato || 1)).toFixed(4)) })) };
      }),
      avisos: ['La composición es la de las personas del resultado.'],
      cruce: cruceDe(gente), vistas_de_cruce: vistas,
    };
  }
  const definicion = cuerpo.definicion || {};
  if ((definicion.criterios || []).some((c) => c.tipo === 'semantico' || (!c.dimension && c.texto))) {
    throw new ErrorDemo('Una consulta con criterios semánticos se compone con sus personas '
      + '(ids_persona).', 400);
  }
  if (!definicion.semilla) {
    throw new ErrorDemo('Falta la semilla del resultado que se ve.', 400, { campo: 'semilla' });
  }
  const guardado = segmentosDemo.get(cuerpo.ejecucion_id);
  const ids = guardado || correrConsulta({ ...definicion, limite: 100000, pagina: 1 })
    .items.map((i) => i.id_persona);
  const limite = Number(definicion.limite) || 50;
  const pagina = Number(definicion.pagina) || 1;
  const segmento = ids.map(persona).filter(Boolean);
  const muestra = segmento.slice((pagina - 1) * limite, pagina * limite);
  const comparacion = dimensiones.map((d) => {
    const seg = contar(segmento, d);
    const mue = contar(muestra, d);
    const baseSeg = segmento.length - seg.sinDato || 1;
    const baseMue = muestra.length - mue.sinDato || 1;
    const categorias = [...new Set([...Object.keys(seg.cuenta), ...Object.keys(mue.cuenta)])]
      .sort().map((categoria) => {
        const ps = (seg.cuenta[categoria] || 0) / baseSeg;
        const pm = (mue.cuenta[categoria] || 0) / baseMue;
        const diferencia = Number(((pm - ps) * 100).toFixed(1));
        return { categoria, segmento: seg.cuenta[categoria] || 0,
                 proporcion_segmento: Number(ps.toFixed(4)),
                 muestra: mue.cuenta[categoria] || 0, proporcion_muestra: Number(pm.toFixed(4)),
                 diferencia_pp: diferencia, se_aparta: Math.abs(diferencia) > umbral };
      });
    return { dimension: d, categorias, sin_dato_segmento: seg.sinDato,
             sin_dato_muestra: mue.sinDato,
             se_apartan: categorias.filter((c) => c.se_aparta).length };
  });
  return {
    ambito: { tipo: 'consulta', nombre: 'Resultado de la consulta', semantica: false,
              semilla: definicion.semilla },
    objetivo_admitido: false, objetivo_cargado: false,
    segmento: segmento.length, muestra: muestra.length,
    muestra_desde: (pagina - 1) * limite + 1, umbral_pp: umbral, comparacion,
    se_apartan: comparacion.reduce((n, d) => n + d.se_apartan, 0),
    segmento_origen: guardado ? 'guardado' : 'recalculado',
    avisos: [
      ...(cuerpo.ejecucion_id && !guardado ? ['No se encontró el segmento guardado de esta '
        + 'consulta: se volvió a calcular. Puede no coincidir exactamente con lo que se vio.']
        : []),
      'La muestra es la página que se ve del sorteo, con su semilla.'],
    cruce: cruceDe(muestra), cruce_segmento: cuerpo.cruce ? cruceDe(segmento) : null,
    vistas_de_cruce: vistas,
  };
}

/* R-COMP.1 — las cuatro vistas de un cruce, como `composicion.tabla_de_cruce`. */
function tablaDeCruceDemo(celdas, a, b, umbral = 30) {
  const filas = [...new Set(celdas.map((c) => c[a]))].sort();
  const columnas = [...new Set(celdas.map((c) => c[b]))].sort();
  const n = filas.map((f) => columnas.map((c) => celdas.find(
    (x) => x[a] === f && x[b] === c)?.observados || 0));
  const porFila = n.map((fila) => fila.reduce((s, v) => s + v, 0));
  const porColumna = columnas.map((_, j) => n.reduce((s, fila) => s + fila[j], 0));
  const total = porFila.reduce((s, v) => s + v, 0);
  const p = (v, base) => (base ? Number((v / base).toFixed(4)) : null);
  return {
    filas, columnas, umbral_base_chica: umbral,
    totales: { filas: porFila, columnas: porColumna, total },
    vistas: {
      n: { etiqueta: 'Cantidad (N)', valores: n },
      columna: { etiqueta: '% de columna', valores: n.map((fila) => fila.map((v, j) => p(v, porColumna[j]))),
                 bases: { columnas: porColumna }, bases_chicas: { columnas: porColumna.map((x) => x < umbral) } },
      fila: { etiqueta: '% de fila', valores: n.map((fila, i) => fila.map((v) => p(v, porFila[i]))),
              bases: { filas: porFila }, bases_chicas: { filas: porFila.map((x) => x < umbral) } },
      total: { etiqueta: '% del total', valores: n.map((fila) => fila.map((v) => p(v, total))),
               bases: { total }, bases_chicas: { total: total < umbral } },
    },
  };
}

/* R-ALE.3 / R-AU.2 — sumar a la audiencia desde una consulta: la selección
   vigente (o una cantidad de ella) o todo el segmento, por el camino de
   convocar, y el paso registrado. */
function sumarAudienciaDemo(encuesta, cuerpo, via) {
  const resultado = cuerpo.resultado || {};
  const semilla = resultado.seleccion?.semilla || null;
  let ids = (resultado.items || []).map((i) => i.id_persona).filter(Boolean);
  let modo = resultado.seleccion?.modo || 'ranking';
  const demografica = resultado.tipo === 'demografica';
  if ((cuerpo.segmento_completo || (cuerpo.cantidad && demografica)) && demografica) {
    const todo = correrConsulta({ ...(cuerpo.definicion || {}), semilla, limite: 100000 });
    ids = todo.items.map((i) => i.id_persona);
    if (!cuerpo.segmento_completo) ids = ids.slice(0, Number(cuerpo.cantidad));
    modo = cuerpo.segmento_completo ? 'segmento_completo' : 'aleatorio';
  } else if (cuerpo.cantidad) {
    ids = ids.slice(0, Number(cuerpo.cantidad));
  }
  ids = [...new Set(ids)];
  if (!ids.length) throw new ErrorDemo('La selección no tiene ninguna persona para agregar.', 400);
  const ya = ids.filter((id) => bd.participaciones.some((p) => p.encuesta_id === encuesta.id
    && p.id_persona === id && p.convocado !== false));
  const existentes = ids.filter((id) => bd.personas.some((p) => p.id_persona === id));
  const nuevos = existentes.filter((id) => !ya.includes(id));
  const convocatoria = nuevos.length ? convocar(encuesta.id, { ids_persona: nuevos })
    : { convocados_total: 0, sin_consentimiento: [], en_lista_negra: 0 };
  const paso = {
    encuesta_id: encuesta.id, via, modo, semilla, definicion: cuerpo.definicion || null,
    pedidas: cuerpo.cantidad || null, en_la_seleccion: ids.length,
    agregadas: convocatoria.convocados_total,
    excluidas: { ya_estaban: ya.length, en_lista_negra: convocatoria.en_lista_negra,
                 sin_consentimiento: convocatoria.sin_consentimiento.length,
                 no_encontrados: ids.length - existentes.length },
    actor: 'demo@equipos.com.uy', creado_en: ahora(),
  };
  bd.pasosDeAudiencia.push(paso);
  return paso;
}

function olasDemo(panelId) {
  return bd.encuestas
    .filter((e) => !panelId || e.panel_id === panelId)
    .map((e) => {
      const propias = bd.participaciones.filter((p) => p.encuesta_id === e.id);
      const respondieron = propias.filter((p) => p.respondio).length;
      return {
        encuesta_id: e.id, panel_id: e.panel_id,
        panel: bd.paneles.find((p) => p.id === e.panel_id)?.nombre,
        nombre: e.nombre, fecha_campo: e.fecha_campo, estado: e.estado,
        ref_estudio: e.ref_estudio,
        convocados: propias.length, respondieron,
        tasa_respuesta: propias.length ? Number((respondieron / propias.length).toFixed(4)) : null,
        calidad_ok: propias.filter((p) => p.calidad_estado === 'ok').length,
        calidad_sospechosa: propias.filter((p) => p.calidad_estado === 'sospechoso').length,
        calidad_pendiente: propias.filter((p) => p.calidad_estado === 'pendiente').length,
        primera_convocatoria: propias.map((p) => p.convocado_en).sort()[0] || null,
        ultima_respuesta: propias.map((p) => p.respondio_en).filter(Boolean).sort().pop() || null,
      };
    });
}

function tableroDemo(panelId) {
  const panel = bd.paneles.find((p) => p.id === panelId);
  if (!panel) throw new ErrorDemo('No existe el panel.', 404);
  const olasDelPanel = new Set(bd.encuestas.filter((e) => e.panel_id === panelId).map((e) => e.id));
  const miembros = miembrosDe(panelId);

  const personas = miembros.map((p) => {
    const propias = bd.participaciones.filter(
      (x) => x.id_persona === p.id_persona && olasDelPanel.has(x.encuesta_id));
    const respuestas = propias.filter((x) => x.respondio).length;
    const ultimo = propias.map((x) => x.convocado_en).sort().pop() || null;
    const dias = ultimo ? Math.floor((Date.now() - new Date(ultimo).getTime()) / 86400000) : null;
    return {
      id_persona: p.id_persona, nombre: p.nombre, email: p.email, sexo: p.sexo,
      localidad: p.localidad, tramo_etario: tramoEtario(p.fecha_nacimiento),
      convocatorias: propias.length, respuestas,
      tasa_respuesta: propias.length ? Number((respuestas / propias.length).toFixed(4)) : null,
      calidad_sospechosa: propias.filter((x) => x.calidad_estado === 'sospechoso').length,
      ultimo_contacto: ultimo, dias_sin_contacto: dias,
      tramo_contacto: dias == null ? 'nunca'
        : dias <= 30 ? 'hasta_30_dias'
        : dias <= 90 ? '31_a_90_dias'
        : dias <= 180 ? '91_a_180_dias' : 'mas_de_180_dias',
    };
  });

  const olas = olasDemo(panelId);
  const convocados = olas.reduce((s, o) => s + o.convocados, 0);
  const respondieron = olas.reduce((s, o) => s + o.respondieron, 0);

  const distribucionContacto = {
    nunca: 0, hasta_30_dias: 0, '31_a_90_dias': 0, '91_a_180_dias': 0, mas_de_180_dias: 0,
  };
  personas.forEach((p) => { distribucionContacto[p.tramo_contacto] += 1; });

  const distribucionConvocatorias = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, '5_o_mas': 0 };
  personas.forEach((p) => {
    distribucionConvocatorias[p.convocatorias < 5 ? String(p.convocatorias) : '5_o_mas'] += 1;
  });

  const porConvocatorias = [...personas].sort((a, b) => b.convocatorias - a.convocatorias);
  const cabeza = personas.length ? Math.max(1, Math.round(personas.length * 0.1)) : 0;
  const totalConvocatorias = personas.reduce((s, p) => s + p.convocatorias, 0);
  const deLaCabeza = porConvocatorias.slice(0, cabeza).reduce((s, p) => s + p.convocatorias, 0);
  const diasConocidos = personas.map((p) => p.dias_sin_contacto).filter((d) => d != null).sort((a, b) => a - b);

  return {
    panel_id: panelId, panel: panel.nombre, estado_membresia: 'activo',
    miembros: personas.length, olas,
    respuesta: {
      convocatorias_emitidas: convocados, respuestas: respondieron,
      tasa_respuesta: convocados ? Number((respondieron / convocados).toFixed(4)) : null,
      miembros_que_respondieron_alguna: personas.filter((p) => p.respuestas).length,
      miembros_nunca_convocados: distribucionContacto.nunca,
    },
    ultimo_contacto: {
      distribucion: distribucionContacto,
      mediana_dias: diasConocidos.length ? diasConocidos[Math.floor(diasConocidos.length / 2)] : null,
      umbral_dormido_dias: 30,
      mas_dormidos: personas.filter((p) => p.dias_sin_contacto != null && p.dias_sin_contacto >= 30)
        .sort((a, b) => b.dias_sin_contacto - a.dias_sin_contacto).slice(0, 15),
      nunca_contactados: personas.filter((p) => p.dias_sin_contacto == null).slice(0, 15),
    },
    convocatorias: {
      distribucion: distribucionConvocatorias,
      promedio_por_miembro: personas.length
        ? Number((totalConvocatorias / personas.length).toFixed(2)) : null,
      maximo: personas.reduce((m, p) => Math.max(m, p.convocatorias), 0),
      concentracion_decil_superior: totalConvocatorias
        ? Number((deLaCabeza / totalConvocatorias).toFixed(4)) : null,
      mas_convocados: porConvocatorias.slice(0, 15),
    },
  };
}

/* Lo que el "store semántico" tiene guardado. La página de cumplimiento lo
   muestra para hacer visible el invariante: solo id_persona, nunca PII. */
export function espiarSemantica() {
  return {
    cuestionarios: bd.semantica.cuestionarios.length,
    individuos: bd.semantica.individuos.map((i) => i.id_persona),
    respuestas: bd.semantica.respuestas.length,
    muestra: bd.semantica.respuestas.slice(0, 5).map((r) => ({
      id_persona: bd.semantica.individuos.find((i) => i.id === r.individuo_id)?.id_persona,
      texto_embebido: r.texto_embebido,
      embedding: r.embedding,
    })),
  };
}

/* ── D88 · Los canales aceptados de una carga (R-CAN) ──────────── */

const CANALES_DE_CARGA_DEMO = { whatsapp: 'WhatsApp', email: 'Correo' };
const MOTIVOS_DE_CANALES_DEMO = {
  sin_celular_valido: 'Sin celular válido', sin_correo: 'Sin correo',
  revoco_el_canal: 'Revocó el canal',
};

/* Lo mismo que `canales_carga.registrar_en_bloque`: quien ya lo tenía no se
   toca, quien lo revocó tampoco (R-CAN.3), y sin dato no se registra. */
function registrarCanalesDemo(carga, declaracion, soloRevisar) {
  const elegidos = Object.entries(declaracion).filter(([, v]) => v);
  if (!elegidos.length) {
    throw new ErrorDemo('Elegí al menos un canal, con la versión del texto con que lo '
      + 'aceptaron.', 400);
  }
  const ids = [...new Set(bd.vinculos.filter((v) => v.carga_id === carga.id)
    .map((v) => v.id_persona))];
  const canales = {};
  elegidos.forEach(([canal, version]) => {
    const resultado = { etiqueta: CANALES_DE_CARGA_DEMO[canal], version_texto: version,
                        registrados: 0, ya_lo_tenian: 0, no: {} };
    ids.forEach((id) => {
      const persona = bd.personas.find((p) => p.id_persona === id);
      const existente = bd.canales.find((c) => c.id_persona === id && c.canal === canal);
      const no = (motivo) => { resultado.no[motivo] = (resultado.no[motivo] || 0) + 1; };
      if (existente?.activa) { resultado.ya_lo_tenian += 1; return; }
      if (existente) { no('revoco_el_canal'); return; }
      if (canal === 'whatsapp' && !/^\+\d{8,15}$/.test(persona?.celular || '')) {
        no('sin_celular_valido'); return;
      }
      if (canal === 'email' && !(persona?.email || '').includes('@')) { no('sin_correo'); return; }
      resultado.registrados += 1;
      if (!soloRevisar) {
        bd.canales.push({ id_persona: id, canal, estado: 'activa', activa: true,
                          version_texto: version, origen: 'carga', otorgado_en: ahora(),
                          revocado_en: null });
      }
    });
    resultado.quedaran = resultado.registrados + resultado.ya_lo_tenian;
    resultado.no_total = Object.values(resultado.no).reduce((n, v) => n + v, 0);
    canales[canal] = resultado;
  });
  if (!soloRevisar) {
    bd.registrosDeCanales.push({
      id: bd.registrosDeCanales.length + 1, carga_id: carga.id, via: 'bloque',
      canales: Object.fromEntries(elegidos), personas: ids.length, resultado: canales,
      actor: 'demo@equipos.com.uy', creado_en: ahora() });
  }
  return { carga_id: carga.id, personas: ids.length, motivos: MOTIVOS_DE_CANALES_DEMO,
           solo_revisar: soloRevisar, canales };
}

/* ── D85 · Convocatoria desde la encuesta (R-CF.1 a R-CF.8) ───────── */

/* Las plantillas aprobadas para mensajes: las de botón de URL (cuya base
   fija Meta y a la que se le agrega el id_persona), una de solo texto y las
   de botón de Flow (D87). `recordatorio_otra` lleva a otra encuesta a
   propósito: es el caso que el aviso de `url_distinta` existe para frenar. */
const URL_OLA_1 = 'https://survey.alchemer.com/s3/7001234/ola-1?pid=';
const PLANTILLAS_MENSAJE_DEMO = [
  { nombre: 'invitacion_estudio', idioma: 'es', estado: 'APPROVED', categoria: 'MARKETING',
    cuerpo: 'Hola {{1}}, te invitamos a responder «{{2}}». Son unos minutos.',
    boton_url: { indice: 0, url: `${URL_OLA_1}{{1}}`, texto: 'Responder', dinamico: true,
                 base: URL_OLA_1 },
    parametros_cuerpo: 2, flow_id: null },
  { nombre: 'recordatorio_estudio', idioma: 'es', estado: 'APPROVED', categoria: 'UTILITY',
    cuerpo: 'Hola {{1}}, la encuesta sigue abierta. Si querés, completala acá.',
    boton_url: { indice: 0, url: `${URL_OLA_1}{{1}}`, texto: 'Completar', dinamico: true,
                 base: URL_OLA_1 },
    parametros_cuerpo: 1, flow_id: null },
  { nombre: 'recordatorio_otra', idioma: 'es', estado: 'APPROVED', categoria: 'UTILITY',
    cuerpo: 'Hola {{1}}, todavía podés responder.',
    boton_url: { indice: 0, url: 'https://survey.alchemer.com/s3/7009999/otra?pid={{1}}',
                 texto: 'Responder', dinamico: true,
                 base: 'https://survey.alchemer.com/s3/7009999/otra?pid=' },
    parametros_cuerpo: 1, flow_id: null },
  { nombre: 'gracias', idioma: 'es', estado: 'APPROVED', categoria: 'UTILITY',
    cuerpo: '¡Gracias {{1}}! Ya registramos tu respuesta.', boton_url: null,
    parametros_cuerpo: 1, flow_id: null },
  // R-CTL.2 — una plantilla con encabezado de imagen: se lista, con el motivo
  // por el que no se puede usar.
  { nombre: 'promo_con_imagen', idioma: 'es', estado: 'APPROVED', categoria: 'MARKETING',
    cuerpo: 'Hola {{1}}, mirá esto.', boton_url: null, parametros_cuerpo: 1, flow_id: null,
    encabezado: { formato: 'IMAGE', texto: null, variable: false },
    no_soportada: 'La plantilla «promo_con_imagen» tiene un encabezado con imagen, que '
      + 'todavía no se puede completar desde el sistema: cada envío fallaría en Meta. '
      + 'Usá una plantilla sin encabezado o con un encabezado de texto fijo.' },
  ...PLANTILLAS_DEMO.map((p) => ({ ...p, boton_url: null, parametros_cuerpo: 0,
                                   indice_flow: 0 })),
].map((p) => ({
  ...p,
  boton: p.flow_id ? 'flow' : p.boton_url ? 'url' : null,
  boton_etiqueta: p.flow_id ? 'Botón de Flow' : p.boton_url ? 'Botón de URL' : 'Solo texto',
}));
const FUENTES_DE_PARAMETRO_DEMO = {
  nombre_panelista: 'Nombre del panelista', nombre_encuesta: 'Nombre de la encuesta',
  // R-CTL.3 — un texto escrito al crear el mensaje, igual para todos.
  texto_fijo: 'Texto fijo (igual para todos)',
};
const PUBLICOS_DEMO = {
  todos: 'Todos', no_enviado: 'No enviado aún',
  no_contestaron: 'No contestaron', respondieron: 'Respondieron',
};
const MOTIVOS_DE_EXCLUSION_DEMO = {
  lista_negra: 'En lista negra', sin_consentimiento: 'Sin consentimiento de contacto',
  sin_preferencia_whatsapp: 'No aceptó WhatsApp como canal',
  sin_preferencia_email: 'No aceptó el correo como canal',
  sin_celular: 'Sin celular', celular_invalido: 'Celular inválido', sin_email: 'Sin correo',
};
const RESULTADOS_DE_AGREGAR_DEMO = {
  agregado: 'Agregado', ya_estaba: 'Ya estaba',
  no_corresponde: 'No corresponde a ningún panelista',
  ambiguo: 'Ambiguo: el celular es de más de una persona',
  en_lista_negra: 'En lista negra', sin_consentimiento: 'Sin consentimiento de contacto',
  formato_invalido: 'Formato inválido',
};
// Sin webhook (R-CF.7, diferido) un envío queda aceptado o fallido.
const RECIBIDOS_DEMO = ['aceptado'];

function cambiarEstadoDemo(encuesta, nuevo, actor = 'demo@equipos.com.uy') {
  if (!['borrador', 'en_campo', 'cerrada'].includes(nuevo)) {
    throw new ErrorDemo(`Estado desconocido: ${nuevo}.`, 400);
  }
  if (encuesta.estado === nuevo) return;
  bd.cambiosDeEstado.push({ encuesta_id: encuesta.id, estado_anterior: encuesta.estado,
                            estado_nuevo: nuevo, actor, creado_en: ahora() });
  encuesta.estado = nuevo;
}

function mensajeDemo(m) {
  const suyos = bd.envios.filter((e) => e.encuesta_mensaje_id === m.id);
  return {
    ...m,
    recibieron: new Set(suyos.filter((e) => RECIBIDOS_DEMO.includes(e.estado))
      .map((e) => e.id_persona)).size,
    fallidos: suyos.filter((e) => e.estado === 'fallido').length,
    ultimo_envio: suyos.length ? suyos[suyos.length - 1].enviado_en : null,
    // P1 — por el estado del último envío de cada persona.
    por_estado: [...new Set(suyos.map((e) => e.id_persona))].reduce((cuenta, id) => {
      const { estado } = estadoDeMensajeDemo(m.id, id);
      return { ...cuenta, [estado]: (cuenta[estado] || 0) + 1 };
    }, {}),
  };
}

function guardarMensajeDemo(encuesta, cuerpo, existente = null) {
  const nombre = String(cuerpo.nombre || '').trim();
  if (!nombre) throw new ErrorDemo('El mensaje necesita un nombre: «Invitación», «Recordatorio 2»…', 400);
  if (bd.mensajes.some((m) => m.encuesta_id === encuesta.id && m !== existente
      && m.nombre.toLowerCase() === nombre.toLowerCase())) {
    throw new ErrorDemo(`La encuesta ya tiene un mensaje «${nombre}».`, 409, { campo: 'nombre' });
  }
  const canal = cuerpo.canal || 'whatsapp';
  const valores = { nombre, canal, plantilla: null, plantilla_idioma: null, parametros: [],
                    url_boton: null, boton: null, flow_id: null, asunto: null, cuerpo: null };
  const avisos = [];
  if (canal === 'whatsapp') {
    const plantilla = PLANTILLAS_MENSAJE_DEMO.find((p) => p.nombre === cuerpo.plantilla
      && (!cuerpo.plantilla_idioma || p.idioma === cuerpo.plantilla_idioma));
    if (!plantilla) throw new ErrorDemo('Elegí una plantilla aprobada.', 400);
    if (plantilla.no_soportada) {
      throw new ErrorDemo(plantilla.no_soportada, 400, { motivo: 'encabezado_no_soportado' });
    }
    const parametros = cuerpo.parametros || [];
    if (parametros.length !== plantilla.parametros_cuerpo) {
      throw new ErrorDemo(`La plantilla tiene ${plantilla.parametros_cuerpo} parámetro(s) en el `
        + `texto y se indicaron ${parametros.length}.`, 400);
    }
    const boton = plantilla.boton === 'flow' ? null : plantilla.boton_url;
    let distinta = null;
    if (boton && !encuesta.url_alchemer) {
      distinta = 'La encuesta todavía no tiene su URL de Alchemer: no se puede comprobar que '
        + 'el botón lleve a esta encuesta.';
    } else if (boton && boton.base !== encuesta.url_alchemer) {
      distinta = `El botón de la plantilla lleva a ${boton.base} y la encuesta está en `
        + `${encuesta.url_alchemer}: la gente iría a otra encuesta.`;
    }
    if (distinta) {
      if (!cuerpo.confirmar_url_distinta) {
        throw new ErrorDemo(distinta, 409, { motivo: 'url_distinta', url_boton: boton?.base,
                                             url_alchemer: encuesta.url_alchemer || null });
      }
      avisos.push(distinta);
    }
    Object.assign(valores, { plantilla: plantilla.nombre, plantilla_idioma: plantilla.idioma,
                             parametros, url_boton: boton?.base || null,
                             boton: plantilla.boton, flow_id: plantilla.flow_id || null });
  } else {
    if (!String(cuerpo.asunto || '').trim() || !String(cuerpo.cuerpo || '').trim()) {
      throw new ErrorDemo('Un mensaje por correo necesita asunto y cuerpo.', 400);
    }
    Object.assign(valores, { asunto: cuerpo.asunto.trim(), cuerpo: cuerpo.cuerpo.trim() });
    if (!encuesta.url_alchemer) {
      avisos.push('La encuesta no tiene URL de Alchemer: el correo va a salir sin enlace.');
    }
  }
  const mensaje = existente || { id: bd.secuencias.mensaje++, encuesta_id: encuesta.id,
                                 creado_en: ahora() };
  Object.assign(mensaje, valores);
  if (!existente) bd.mensajes.push(mensaje);
  return { ...mensajeDemo(mensaje), avisos };
}

function publicoDemo(encuestaId, mensajeId, cual, idPersona = null) {
  if (cual === 'individual') {
    if (!bd.participaciones.some((p) => p.encuesta_id === encuestaId
        && p.id_persona === idPersona)) {
      throw new ErrorDemo('Esa persona no está en la convocatoria de la encuesta.', 404);
    }
    return [idPersona];
  }
  const recibio = (id) => bd.envios.some((e) => e.encuesta_mensaje_id === mensajeId
    && e.id_persona === id && RECIBIDOS_DEMO.includes(e.estado));
  return bd.participaciones.filter((p) => p.encuesta_id === encuestaId)
    .filter((p) => (cual === 'no_enviado' ? !recibio(p.id_persona)
      : cual === 'no_contestaron' ? !p.respondio
        : cual === 'respondieron' ? p.respondio : true))
    .map((p) => p.id_persona);
}

function contactablesDemo(ids, canal) {
  const excluidos = {};
  const contactables = [];
  ids.forEach((id) => {
    const persona = bd.personas.find((x) => x.id_persona === id);
    const excluir = (motivo) => { excluidos[motivo] = (excluidos[motivo] || 0) + 1; };
    if (listaNegraDe(id)) return excluir('lista_negra');
    if (!vigente(id, 'contacto_participacion')) return excluir('sin_consentimiento');
    const preferencia = canal === 'correo' ? 'email' : 'whatsapp';
    if (!bd.canales.some((c) => c.id_persona === id && c.canal === preferencia && c.activa)) {
      return excluir(`sin_preferencia_${preferencia}`);
    }
    if (canal === 'whatsapp' && !persona?.celular) return excluir('sin_celular');
    if (canal === 'whatsapp' && !/^\+\d{8,15}$/.test(persona.celular)) return excluir('celular_invalido');
    if (canal === 'correo' && !persona?.email) return excluir('sin_email');
    contactables.push(id);
  });
  return { contactables, excluidos };
}

function previaDemo(encuesta, mensaje, cual, idPersona = null) {
  const ids = publicoDemo(encuesta.id, mensaje.id, cual, idPersona);
  // R-SEG.3 — si ya lo recibió, cuándo y en qué estado.
  const ultimo = idPersona ? estadoDeMensajeDemo(mensaje.id, idPersona) : null;
  const yaRecibio = ultimo && ['enviado', 'entregado', 'leido'].includes(ultimo.estado)
    ? { enviado_en: ultimo.enviado_en, estado: ultimo.estado, estado_etiqueta: ultimo.etiqueta }
    : null;
  const { contactables, excluidos } = contactablesDemo(ids, mensaje.canal);
  const ya = contactables.filter((id) => bd.envios.some((e) => e.encuesta_mensaje_id === mensaje.id
    && e.id_persona === id && RECIBIDOS_DEMO.includes(e.estado)));
  const motivos = [];
  if (encuesta.estado !== 'en_campo') {
    motivos.push(encuesta.estado === 'cerrada'
      ? 'La encuesta está cerrada: no se envían mensajes.'
      : 'La encuesta está en borrador: los mensajes se envían con la encuesta en campo.');
  }
  if (!contactables.length) motivos.push('Nadie del público elegido puede recibir este mensaje.');
  // R-CTL.1 — en cada envío, el botón vigente contra la URL vigente.
  const vigente = PLANTILLAS_MENSAJE_DEMO.find((p) => p.nombre === mensaje.plantilla
    && p.idioma === mensaje.plantilla_idioma);
  const boton = mensaje.canal === 'whatsapp' && mensaje.boton === 'url' ? vigente?.boton_url : null;
  const urls = boton ? { url_boton: boton.base, url_alchemer: encuesta.url_alchemer || null,
                         coinciden: boton.base === encuesta.url_alchemer } : null;
  if (urls && !urls.coinciden) {
    motivos.push('El botón de la plantilla no lleva a la URL de Alchemer de la encuesta: '
      + 'la gente iría a otro lado.');
  }
  return {
    urls,
    encuesta_id: encuesta.id, mensaje: mensajeDemo(mensaje), publico: cual,
    publico_etiqueta: PUBLICOS_DEMO[cual] || 'Una persona', en_el_publico: ids.length,
    ya_recibio: yaRecibio,
    recibiran: contactables.length, ya_recibieron: ya.length, excluidos,
    excluidos_total: Object.values(excluidos).reduce((n, v) => n + v, 0),
    etiquetas: MOTIVOS_DE_EXCLUSION_DEMO,
    avisos: yaRecibio ? [`Ya lo recibió el ${String(yaRecibio.enviado_en).slice(0, 10)} `
      + `(${yaRecibio.estado_etiqueta}). Para enviárselo de nuevo hay que confirmarlo.`]
      : ya.length ? [`${ya.length} persona(s) ya recibieron este mensaje y lo van a recibir `
      + 'de nuevo. Para no repetírselo, elegí «No enviado aún».'] : [],
    motivos, puede_enviar: !motivos.length, _destinatarios: contactables,
    envio_en_curso: ajustesDemo.envioTrabadoDe === mensaje.id ? (() => {
      const t = trabajoTrabadoDemo(mensaje);
      return { trabajo_id: t.trabajo_id, estado: t.estado, trabado: t.trabado,
               sin_progreso_desde: t.sin_progreso_desde,
               minutos_sin_progreso: t.minutos_sin_progreso,
               acciones_trabado: t.acciones_trabado };
    })() : null,
  };
}

/* La copia demo «envía» en el acto y deja el trabajo terminado: la pantalla
   lo sigue igual que a uno de verdad. El primer mensaje que alguien recibe
   lo deja convocado (R-CF.6). */
function enviarDemo(encuesta, mensaje, cual, idPersona = null, confirmarReenvio = false) {
  const vista = previaDemo(encuesta, mensaje, cual, idPersona);
  if (!vista.puede_enviar) {
    throw new ErrorDemo(`No se puede enviar este mensaje: ${vista.motivos.join(' ')}`, 409,
                        { motivos: vista.motivos });
  }
  if (vista.ya_recibio && !confirmarReenvio) {
    throw new ErrorDemo(vista.avisos[0], 409, { motivo: 'ya_recibio', ya_recibio: vista.ya_recibio });
  }
  const trabajoId = bd.secuencias.trabajo++;
  vista._destinatarios.forEach((id) => {
    bd.envios.push({ encuesta_mensaje_id: mensaje.id, id_persona: id, canal: mensaje.canal,
                     trabajo_id: trabajoId, enviado_en: ahora(), estado: 'aceptado', error: null });
    const participacion = bd.participaciones.find(
      (p) => p.encuesta_id === encuesta.id && p.id_persona === id);
    if (participacion && !participacion.respondio && !participacion.convocado) {
      Object.assign(participacion, { convocado: true, convocado_en: ahora() });
    }
  });
  const n = vista._destinatarios.length;
  bd.trabajos.push({
    trabajo_id: trabajoId, destino: { tipo: 'mensaje', id: mensaje.id },
    estado: 'terminada', estado_etiqueta: 'Terminado', terminal: true,
    lotes_total: 1, lotes_ok: 1, lotes_fallidos: 0, filas_total: n, filas_procesadas: n,
    porcentaje: 100, operacion: 'envio_mensaje', creado_en: ahora(), fallidos: [],
    resumen: { enviados: n, fallidos: 0, salteados: 0, excluidos_al_enviar: 0,
               operacion: 'envio_mensaje', mensaje_id: mensaje.id },
    publico: cual, individual: cual === 'individual', lanzado_por: 'demo@equipos.com.uy',
  });
  return { trabajo_id: trabajoId, estado: 'encolada', recibiran: n };
}

function agregarPanelistasDemo(encuesta, texto) {
  if (encuesta.estado === 'cerrada') {
    throw new ErrorDemo('La encuesta está cerrada: no se agregan panelistas. Reabrila para '
      + 'sumar gente.', 409, { motivo: 'encuesta_cerrada' });
  }
  const lineas = String(texto || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const resultado = lineas.map((linea) => {
    let candidatas;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(linea)) {
      candidatas = bd.personas.filter((p) => p.id_persona === linea.toLowerCase());
    } else if (linea.includes('@')) {
      candidatas = bd.personas.filter((p) => (p.email || '').toLowerCase() === linea.toLowerCase());
    } else {
      const numero = celularDemo(linea);
      if (!numero) return { linea, resultado: 'formato_invalido', id_persona: null };
      candidatas = bd.personas.filter((p) => celularDemo(p.celular) === numero);
      if (candidatas.length > 1) return { linea, resultado: 'ambiguo', id_persona: null };
    }
    if (!candidatas.length) return { linea, resultado: 'no_corresponde', id_persona: null };
    const id = candidatas[0].id_persona;
    const ya = bd.participaciones.find((p) => p.encuesta_id === encuesta.id
      && p.id_persona === id && p.convocado);
    if (ya) return { linea, resultado: 'ya_estaba', id_persona: id };
    if (listaNegraDe(id)) return { linea, resultado: 'en_lista_negra', id_persona: id };
    if (!vigente(id, 'contacto_participacion')) {
      return { linea, resultado: 'sin_consentimiento', id_persona: id };
    }
    const existente = bd.participaciones.find(
      (p) => p.encuesta_id === encuesta.id && p.id_persona === id);
    if (existente) Object.assign(existente, { convocado: true, convocado_en: ahora() });
    else {
      bd.participaciones.push({
        encuesta_id: encuesta.id, id_persona: id, origen: 'convocatoria', convocado: true,
        convocado_en: ahora(), respondio: false, respondio_en: null, calidad_estado: 'pendiente',
      });
    }
    if (encuesta.estado === 'borrador') cambiarEstadoDemo(encuesta, 'en_campo');
    return { linea, resultado: 'agregado', id_persona: id };
  });
  const conteo = Object.fromEntries(Object.keys(RESULTADOS_DE_AGREGAR_DEMO).map((k) => [k, 0]));
  resultado.forEach((r) => { conteo[r.resultado] += 1; });
  return {
    encuesta_id: encuesta.id,
    lineas: resultado.map((r) => ({ ...r, etiqueta: RESULTADOS_DE_AGREGAR_DEMO[r.resultado] })),
    conteo, etiquetas: RESULTADOS_DE_AGREGAR_DEMO,
  };
}

function enviosPorPersonaDemo(encuestaId) {
  const salida = {};
  bd.envios.forEach((e) => {
    const mensaje = bd.mensajes.find((m) => m.id === e.encuesta_mensaje_id);
    if (mensaje?.encuesta_id !== encuestaId) return;
    (salida[e.id_persona] = salida[e.id_persona] || []).push({
      mensaje: mensaje.nombre, canal: e.canal, enviado_en: e.enviado_en,
      estado: e.estado, error: e.error });
  });
  return salida;
}

function responderConvocatoriaDemo(metodo, partes, cuerpo, consulta) {
  if (metodo === 'GET' && partes[0] === 'mensajes' && partes[1] === 'plantillas') {
    return { plantillas: PLANTILLAS_MENSAJE_DEMO, configurado: true, faltan: [], avisos: [],
             fuentes_de_parametro: FUENTES_DE_PARAMETRO_DEMO,
             botones: { url: 'Botón de URL', flow: 'Botón de Flow' } };
  }
  if (partes[0] === 'ingestas') {
    if (metodo === 'GET' && partes.length === 1) {
      return { items: bd.trabajos.filter((t) => (!consulta.destino_tipo
        || t.destino.tipo === consulta.destino_tipo)
        && (!consulta.destino_id || t.destino.id === Number(consulta.destino_id)))
        .reverse().slice(0, Number(consulta.limite || 20)) };
    }
    const trabajo = bd.trabajos.find((t) => t.trabajo_id === Number(partes[1]));
    if (metodo === 'GET' && trabajo) return trabajo;
    // D101 · R-ENV.2 — reanudar o cerrar un trabajo trabado.
    if (metodo === 'POST' && trabajo && partes[2] === 'trabado') {
      if (!trabajo.trabado) {
        throw new ErrorDemo('Este trabajo no está trabado.', 409, { motivo: 'no_trabado' });
      }
      const intervencion = { accion: partes[3], lotes: [5, 6, 7], estado_anterior: trabajo.estado,
        actor_email: 'demo@equipos.com.uy', creado_en: ahora() };
      ajustesDemo.envioTrabadoDe = null;
      if (partes[3] === 'reanudar') {
        Object.assign(trabajo, { trabado: false, acciones_trabado: [], estado: 'terminada',
          estado_etiqueta: 'Terminada', terminal: true, lotes_ok: 8, lotes_pendientes: 0,
          filas_procesadas: 390, porcentaje: 100,
          resumen: { enviados: 140, fallidos: 0, salteados: 0, excluidos_al_enviar: 0 } });
        trabajo.intervenciones.push(intervencion);
        return { ...trabajo, reencolados: [5, 6, 7] };
      }
      Object.assign(trabajo, { trabado: false, acciones_trabado: [],
        estado: 'terminada_con_errores', estado_etiqueta: 'Terminada con errores',
        terminal: true, lotes_fallidos: 3, lotes_pendientes: 0, porcentaje: 100,
        resumen: { enviados: 250, fallidos: 0, salteados: 0, excluidos_al_enviar: 0 },
        fallidos: [5, 6, 7].map((indice) => ({ indice, error: 'Cerrado a mano.' })) });
      trabajo.intervenciones.push(intervencion);
      return trabajo;
    }
    return undefined;
  }
  if (partes[0] !== 'encuestas' || partes.length < 3) return undefined;
  const encuesta = bd.encuestas.find((e) => e.id === Number(partes[1]));
  if (!['estados', 'panelistas', 'mensajes'].includes(partes[2])) return undefined;
  if (!encuesta) throw new ErrorDemo('No existe la encuesta.', 404);

  if (metodo === 'GET' && partes[2] === 'estados') {
    return { items: bd.cambiosDeEstado.filter((c) => c.encuesta_id === encuesta.id).reverse() };
  }
  if (metodo === 'POST' && partes[2] === 'panelistas') {
    return agregarPanelistasDemo(encuesta, cuerpo.lineas);
  }
  if (partes[2] === 'mensajes' && partes.length === 3) {
    if (metodo === 'GET') {
      return { items: bd.mensajes.filter((m) => m.encuesta_id === encuesta.id).map(mensajeDemo),
               publicos: PUBLICOS_DEMO };
    }
    if (metodo === 'POST') return guardarMensajeDemo(encuesta, cuerpo);
  }
  const mensaje = bd.mensajes.find((m) => m.id === Number(partes[3])
    && m.encuesta_id === encuesta.id);
  if (!mensaje) throw new ErrorDemo('No existe el mensaje.', 404);
  if (partes.length === 4 && metodo === 'PATCH') return guardarMensajeDemo(encuesta, cuerpo, mensaje);
  if (partes.length === 4 && metodo === 'DELETE') {
    if (bd.envios.some((e) => e.encuesta_mensaje_id === mensaje.id)) {
      throw new ErrorDemo(`El mensaje «${mensaje.nombre}» ya se envió: no se borra.`, 409);
    }
    bd.mensajes = bd.mensajes.filter((m) => m !== mensaje);
    return { borrado: mensaje.id };
  }
  if (partes[4] === 'envio' && metodo === 'POST') {
    const cual = cuerpo.publico || 'no_enviado';
    if (cuerpo.solo_revisar) {
      const { _destinatarios, ...vista } = previaDemo(encuesta, mensaje, cual, cuerpo.id_persona);
      return vista;
    }
    return enviarDemo(encuesta, mensaje, cual, cuerpo.id_persona, !!cuerpo.confirmar_reenvio);
  }
  // R-SEG.2 — los lanzamientos, sus destinatarios y su CSV.
  if (partes[4] === 'lanzamientos') {
    if (metodo === 'GET' && partes.length === 5) return { items: lanzamientosDemo(mensaje) };
    const lanzamiento = lanzamientosDemo(mensaje).find((l) => String(l.trabajo_id) === partes[5]);
    if (!lanzamiento) throw new ErrorDemo('No existe ese lanzamiento de este mensaje.', 404);
    if (metodo === 'GET' && partes.length === 6) {
      return destinatariosDemo(mensaje, lanzamiento, consulta);
    }
    if (metodo === 'POST' && partes[6] === 'csv') {
      const todos = destinatariosDemo(mensaje, lanzamiento,
        { estado: (cuerpo.estado || []).join(','), buscar: cuerpo.buscar, por_pagina: 100000 });
      const lineas = ['id_persona,nombre,celular,estado,ultimo_cambio,motivo',
        ...todos.items.map((d) => [d.id_persona, d.nombre, d.celular, d.estado_etiqueta,
          d.actualizado_en, d.motivo_etiqueta || ''].map((v) => `"${String(v ?? '')
          .replaceAll('"', '""')}"`).join(','))];
      return { csv: `${lineas.join('\n')}\n`, filas: todos.items.length,
               nombre: `envio_${mensaje.id}_${lanzamiento.trabajo_id}.csv` };
    }
  }
  // R-SEG.4 — a un número de prueba.
  if (partes[4] === 'pruebas') {
    bd.pruebasDeMensaje = bd.pruebasDeMensaje || [];
    const propias = () => bd.pruebasDeMensaje.filter((x) => x.mensaje_id === mensaje.id);
    const hoy = () => propias().filter((x) => x.enviado_en.slice(0, 10) === ahora().slice(0, 10)).length;
    if (metodo === 'POST') {
      if (mensaje.canal !== 'whatsapp') {
        throw new ErrorDemo('La prueba es para mensajes de WhatsApp.', 400);
      }
      const numero = celularDemo(cuerpo.celular);
      if (!numero) throw new ErrorDemo('El número no es un celular válido.', 400, { campo: 'celular' });
      if (hoy() >= TOPE_PRUEBAS_DEMO) {
        throw new ErrorDemo(`Ya se mandaron ${TOPE_PRUEBAS_DEMO} pruebas de este mensaje hoy.`,
                            409, { motivo: 'tope_de_pruebas' });
      }
      const prueba = { id: bd.pruebasDeMensaje.length + 1, mensaje_id: mensaje.id, celular: numero,
        nombre: cuerpo.nombre || null, actor: 'demo@equipos.com.uy', enviado_en: ahora(),
        actualizado_en: ahora(), estado: 'aceptado', estado_etiqueta: 'Enviado', error: null,
        motivo_etiqueta: null };
      bd.pruebasDeMensaje.push(prueba);
      return { ...prueba, avisos: [], restantes_hoy: TOPE_PRUEBAS_DEMO - hoy() };
    }
    return { items: propias().slice().reverse(), tope_diario: TOPE_PRUEBAS_DEMO,
             restantes_hoy: TOPE_PRUEBAS_DEMO - hoy() };
  }
  return undefined;
}

/* R-SEG.1 (D102) — el estado de una persona con un mensaje es el de su
   último envío. Las etiquetas y los motivos son los del servidor
   (`mensajes.ESTADOS_DE_SEGUIMIENTO`, `mensajes.MOTIVOS_DE_META`). */
const ESTADOS_DE_SEGUIMIENTO_DEMO = {
  no_enviado: 'No enviado', enviado: 'Enviado', entregado: 'Entregado', leido: 'Leído',
  fallido: 'Con error',
};
const SEGUIMIENTO_DEMO = { aceptado: 'enviado', entregado: 'entregado', leido: 'leido',
                           fallido: 'fallido' };
const MOTIVOS_DE_META_DEMO = {
  131026: 'El número no tiene WhatsApp (o no aceptó las condiciones de WhatsApp)',
  131049: 'Meta no lo entregó para cuidar la experiencia del usuario',
  131047: 'Pasaron más de 24 h desde el último mensaje de la persona',
};
const TOPE_PRUEBAS_DEMO = 10;

function motivoDemo(envio) {
  const codigo = envio.error_codigo ? String(envio.error_codigo) : null;
  return codigo && MOTIVOS_DE_META_DEMO[codigo] ? [codigo, MOTIVOS_DE_META_DEMO[codigo]]
    : ['otro', envio.error || 'Error sin código de Meta'];
}

function estadoDeMensajeDemo(mensajeId, idPersona) {
  const propios = bd.envios.filter((e) => e.encuesta_mensaje_id === mensajeId
    && e.id_persona === idPersona);
  if (!propios.length) return { estado: 'no_enviado', etiqueta: 'No enviado' };
  const ultimo = propios[propios.length - 1];
  const estado = SEGUIMIENTO_DEMO[ultimo.estado] || ultimo.estado;
  const salida = { estado, etiqueta: ESTADOS_DE_SEGUIMIENTO_DEMO[estado],
                   enviado_en: ultimo.enviado_en,
                   actualizado_en: ultimo.actualizado_en || ultimo.enviado_en,
                   envios: propios.length };
  if (estado === 'fallido') {
    const [motivo, etiqueta] = motivoDemo(ultimo);
    Object.assign(salida, { motivo, motivo_etiqueta: etiqueta, error: ultimo.error });
  }
  return salida;
}

/* P1 — Meta dijo que el número no tiene WhatsApp. */
function sinWhatsappDemo(idPersona) {
  const ultimo = bd.envios.filter((e) => e.id_persona === idPersona && e.canal === 'whatsapp')
    .slice(-1)[0];
  return ultimo && ultimo.estado === 'fallido' && String(ultimo.error_codigo) === '131026'
    ? { detectado_en: ultimo.actualizado_en || ultimo.enviado_en,
        motivo: MOTIVOS_DE_META_DEMO[131026] } : null;
}

/* R-SEG.2 — los envíos de un mensaje agrupados por trabajo; lo de antes del
   seguimiento (sin trabajo) es «anteriores». */
function lanzamientosDemo(mensaje) {
  const grupos = new Map();
  bd.envios.filter((e) => e.encuesta_mensaje_id === mensaje.id).forEach((e) => {
    const clave = e.trabajo_id ?? 'anteriores';
    if (!grupos.has(clave)) grupos.set(clave, []);
    grupos.get(clave).push(e);
  });
  return [...grupos.entries()].map(([clave, envios]) => {
    const trabajo = bd.trabajos.find((t) => t.trabajo_id === clave);
    const por = {};
    envios.forEach((e) => {
      const estado = SEGUIMIENTO_DEMO[e.estado] || e.estado;
      por[estado] = (por[estado] || 0) + 1;
    });
    return {
      trabajo_id: clave, creado_en: trabajo?.creado_en || null,
      estado: trabajo?.estado || null, lanzado_por: trabajo?.lanzado_por || null,
      publico: trabajo?.publico || null,
      publico_etiqueta: trabajo?.individual ? 'Una persona'
        : PUBLICOS_DEMO[trabajo?.publico] || null,
      individual: !!trabajo?.individual,
      destinatarios: new Set(envios.map((e) => e.id_persona)).size,
      registrados: envios.length, por_estado: por,
    };
  }).sort((a, b) => String(b.creado_en || '').localeCompare(String(a.creado_en || '')));
}

function destinatariosDemo(mensaje, lanzamiento, consulta = {}) {
  const estados = consulta.estado ? String(consulta.estado).split(',').filter(Boolean) : [];
  const texto = String(consulta.buscar || '').toLowerCase();
  const todas = bd.envios.filter((e) => e.encuesta_mensaje_id === mensaje.id
    && (e.trabajo_id ?? 'anteriores') === lanzamiento.trabajo_id);
  const filas = todas.map((e) => {
    const persona = bd.personas.find((x) => x.id_persona === e.id_persona) || {};
    const estado = SEGUIMIENTO_DEMO[e.estado] || e.estado;
    const [motivo, etiqueta] = estado === 'fallido' ? motivoDemo(e) : [null, null];
    return { id_persona: e.id_persona, nombre: persona.nombre || null,
             celular: persona.celular || null,
             contacto: mensaje.canal === 'correo' ? persona.email : persona.celular,
             estado, estado_etiqueta: ESTADOS_DE_SEGUIMIENTO_DEMO[estado],
             enviado_en: e.enviado_en, actualizado_en: e.actualizado_en || e.enviado_en,
             error: estado === 'fallido' ? e.error : null, motivo, motivo_etiqueta: etiqueta };
  }).filter((d) => (!estados.length || estados.includes(d.estado))
    && (!texto || String(d.nombre || '').toLowerCase().includes(texto)
      || String(d.celular || '').includes(texto.replace(/\D/g, '') || '\u0000')));
  const porPagina = Number(consulta.por_pagina) || 50;
  const pagina = Number(consulta.pagina) || 1;
  const grupos = {};
  filas.filter((d) => d.estado === 'fallido').forEach((d) => {
    grupos[d.motivo] = grupos[d.motivo] || { motivo: d.motivo, etiqueta: d.motivo_etiqueta,
                                             personas: 0 };
    grupos[d.motivo].personas += 1;
  });
  const por = {};
  todas.forEach((e) => {
    const estado = SEGUIMIENTO_DEMO[e.estado] || e.estado;
    por[estado] = (por[estado] || 0) + 1;
  });
  return {
    mensaje: { id: mensaje.id, nombre: mensaje.nombre, canal: mensaje.canal },
    trabajo_id: lanzamiento.trabajo_id,
    items: filas.slice((pagina - 1) * porPagina, pagina * porPagina),
    total: filas.length, pagina, por_pagina: porPagina,
    paginas: Math.max(1, Math.ceil(filas.length / porPagina)),
    por_estado: por, fallidos_por_motivo: Object.values(grupos),
    celular_completo: true, estados: ESTADOS_DE_SEGUIMIENTO_DEMO,
  };
}

/* R-CON.1 — una definición de consulta en palabras, como
   `descripcion_consulta.describir`. */
const OPERADOR_EN_PALABRAS_DEMO = {
  eq: 'es', ne: 'no es', in: 'es alguno de:', not_in: 'no es ninguno de:',
  lt: 'es menor que', lte: 'es hasta', gt: 'es mayor que', gte: 'es desde', contiene: 'contiene',
};

function describirDefinicionDemo(definicion) {
  const criterios = ((definicion || {}).criterios || []).map((c) => {
    if (c.tipo === 'semantico') return { texto: `Dijo algo sobre «${c.texto}»`, vigente: true };
    if (['encuesta', 'cliente', 'tematica', 'participacion'].includes(c.dimension)) {
      const encuesta = c.dimension === 'encuesta'
        ? bd.encuestas.find((e) => e.id === Number(c.valor)) : null;
      if (c.dimension === 'encuesta' && !encuesta) {
        return { texto: c.etiqueta || `La encuesta ${c.valor}`, vigente: false,
                 motivo: `La encuesta ${c.valor} ya no existe.` };
      }
      return { texto: c.etiqueta || `${c.dimension} ${c.valor}`, vigente: true };
    }
    const atributo = (bd.atributos || []).find((a) => a.clave === c.dimension);
    const valores = Array.isArray(c.valor) ? c.valor : [c.valor];
    const categorias = Object.fromEntries((atributo?.categorias || [])
      .map((x) => [x.clave, x.etiqueta]));
    const faltan = Object.keys(categorias).length
      ? valores.filter((v) => !(String(v) in categorias)) : [];
    let palabras = OPERADOR_EN_PALABRAS_DEMO[c.operador || 'eq'] || c.operador;
    if (valores.length === 1 && c.operador === 'in') palabras = 'es';
    if (valores.length === 1 && c.operador === 'not_in') palabras = 'no es';
    const texto = `${atributo?.etiqueta || c.dimension} ${palabras} ${valores
      .map((v) => categorias[v] || v).join(', ')}`;
    if (!atributo && c.dimension !== 'edad') {
      return { texto, vigente: false, motivo: `El atributo «${c.dimension}» ya no existe en el catálogo.` };
    }
    return faltan.length ? { texto, vigente: false, motivo: `Ya no existe: ${faltan.join(', ')}.` }
      : { texto, vigente: true };
  });
  return { criterios, panel: null, texto: criterios.map((c) => c.texto).join(' · '),
           vigente: criterios.every((c) => c.vigente) };
}

/* La Ola 1 de la semilla: su URL de Alchemer, la invitación que se le mandó
   y cómo le fue a cada envío (R-CF.6), y sus cambios de estado. */
function sembrarConvocatoriaDemo() {
  const ola = bd.encuestas.find((e) => e.nombre === 'Ola 1 — Consumo de bebidas');
  if (!ola) return;
  ola.url_alchemer = URL_OLA_1;
  bd.cambiosDeEstado.push(
    { encuesta_id: ola.id, estado_anterior: 'borrador', estado_nuevo: 'en_campo',
      actor: 'sistema', creado_en: diasAtras(40) },
    { encuesta_id: ola.id, estado_anterior: 'en_campo', estado_nuevo: 'cerrada',
      actor: 'demo@equipos.com.uy', creado_en: diasAtras(20) });
  const invitacion = { id: bd.secuencias.mensaje++, encuesta_id: ola.id, nombre: 'Invitación',
    canal: 'whatsapp', plantilla: 'invitacion_estudio', plantilla_idioma: 'es',
    parametros: ['nombre_panelista', 'nombre_encuesta'], url_boton: URL_OLA_1,
    boton: 'url', flow_id: null, asunto: null, cuerpo: null, creado_en: diasAtras(40) };
  bd.mensajes.push(invitacion);
  const estados = ['aceptado', 'aceptado', 'aceptado', 'fallido', 'aceptado', 'aceptado'];
  bd.participaciones.filter((p) => p.encuesta_id === ola.id).slice(0, estados.length)
    .forEach((p, i) => bd.envios.push({
      encuesta_mensaje_id: invitacion.id, id_persona: p.id_persona, canal: 'whatsapp',
      trabajo_id: null, enviado_en: diasAtras(40), estado: estados[i],
      error: estados[i] === 'fallido' ? 'El número no tiene WhatsApp (131026).' : null,
      error_codigo: estados[i] === 'fallido' ? '131026' : null }));
  // D87 — la Ola 3 usó la sección «WhatsApp Flow»: lo enviado quedó migrado
  // a un mensaje con botón de Flow, como lo deja la 0036.
  const movilidad = bd.encuestas.find((e) => e.nombre === 'Ola 3 — Movilidad urbana');
  if (movilidad) {
    const flow = { id: bd.secuencias.mensaje++, encuesta_id: movilidad.id,
      nombre: 'WhatsApp Flow', canal: 'whatsapp', plantilla: 'invitacion_ola',
      plantilla_idioma: 'es', parametros: [], url_boton: null, boton: 'flow',
      flow_id: '7412880031', asunto: null, cuerpo: null, creado_en: diasAtras(10) };
    bd.mensajes.push(flow);
    sembrarBandejaDemo(movilidad, flow);
  }
}

/* R-WA (D98) — lo que llegó por el webhook: respuestas del Flow de la Ola 3
   (con envío: persona y encuesta), una encuesta de afuera agrupada por el
   token, y comentarios. Las preguntas son las de `FLOW_DEMO`. */
const FLOW_DEMO = {
  screen_0_Radio_1: { texto: '¿Cómo se traslada habitualmente?', tipo: 'cerrada',
    opciones: { '0_Omnibus': 'Ómnibus', '1_Auto': 'Auto', '2_Bici': 'Bicicleta' } },
  screen_1_Checkbox_2: { texto: '¿Qué problemas encuentra?', tipo: 'multiple',
    opciones: { '0_Demoras': 'Demoras', '1_Costo': 'Costo' } },
  screen_1_TextArea_3: { texto: '¿Qué mejoraría del transporte?', tipo: 'abierta', opciones: {} },
  // Etiqueta dinámica en el Flow: no se puede traducir.
  screen_1_Text_4: { texto: null, tipo: 'abierta', opciones: {} },
};

function sembrarBandejaDemo(movilidad, flow) {
  const respuestas = [
    { screen_0_Radio_1: '0_Omnibus', screen_1_Checkbox_2: ['0_Demoras'],
      screen_1_TextArea_3: 'Más frecuencias de noche', screen_1_Text_4: 'Centro' },
    { screen_0_Radio_1: '2_Bici', screen_1_Checkbox_2: ['0_Demoras', '1_Costo'],
      screen_1_TextArea_3: 'Ciclovías conectadas', screen_1_Text_4: 'Pocitos' },
    { screen_0_Radio_1: '1_Auto', screen_1_Checkbox_2: [],
      screen_1_TextArea_3: 'Estacionamiento', screen_1_Text_4: 'Carrasco' },
  ];
  // Del panel de la encuesta. Sin tocar su convocatoria ni sus envíos: la
  // demo de la Ola 3 sigue «sin convocar» para las otras pantallas.
  const delPanel = bd.membresias.filter((m) => m.panel_id === movilidad.panel_id)
    .map((m) => ({ id_persona: m.id_persona }));
  const personas = (delPanel.length ? delPanel : bd.personas).slice(0, respuestas.length);
  personas.forEach((p, i) => {
    const persona = bd.personas.find((x) => x.id_persona === p.id_persona);
    bd.whatsapp.push({ id: bd.whatsapp.length + 1, tipo: 'flow', recibido_en: diasAtras(8 - i),
      telefono: persona?.celular || '+59899000000', encuesta_id: movilidad.id,
      encuesta_mensaje_id: flow.id, id_persona: p.id_persona, grupo: null,
      flow_token: p.id_persona, respuesta: respuestas[i], texto: null, inconsistencia: null });
  });
  if (personas[1]) {
    const persona = bd.personas.find((x) => x.id_persona === personas[1].id_persona);
    bd.whatsapp.push({ id: bd.whatsapp.length + 1, tipo: 'comentario', recibido_en: diasAtras(6),
      telefono: persona?.celular || '+59899000000', encuesta_id: movilidad.id,
      encuesta_mensaje_id: flow.id, id_persona: personas[1].id_persona, grupo: null,
      flow_token: null, respuesta: null, texto: 'El formulario se cortó a la mitad, ¿lo repito?',
      inconsistencia: null });
  }
  [['+59891234567', { pregunta_1: 'Sí', pregunta_2: 'Muy conforme' }],
   ['+59892345678', { pregunta_1: 'No', pregunta_2: 'Poco conforme' }]].forEach(([tel, r], i) => {
    bd.whatsapp.push({ id: bd.whatsapp.length + 1, tipo: 'flow', recibido_en: diasAtras(3 - i),
      telefono: tel, encuesta_id: null, encuesta_mensaje_id: null, id_persona: null,
      grupo: 'SONDEO_CLIENTE', flow_token: `tpl=SONDEO_CLIENTE|${tel.slice(1)}`, respuesta: r,
      texto: null, inconsistencia: null });
  });
  bd.whatsapp.push({ id: bd.whatsapp.length + 1, tipo: 'comentario', recibido_en: diasAtras(1),
    telefono: '+59893456789', encuesta_id: null, encuesta_mensaje_id: null, id_persona: null,
    grupo: 'GENERAL', flow_token: null, respuesta: null, texto: 'Hola, ¿esto de qué es?',
    inconsistencia: null });
}

function ordenDeCamposDemo(claves) {
  const vistas = [...new Set(claves)];
  const clave = (nombre, i) => {
    const m = /^screen_(\d+)_(?:.*?_(\d+)$)?/.exec(nombre);
    return m ? [0, Number(m[1]), m[2] ? Number(m[2]) : 1e6, i] : [1, 0, 0, i];
  };
  return vistas.map((n, i) => [clave(n, i), n])
    .sort((a, b) => a[0].reduce((d, v, k) => d || v - b[0][k], 0)).map(([, n]) => n);
}

function filtrarBandejaDemo(consulta, tipo) {
  return bd.whatsapp.filter((w) => w.tipo === tipo
    && (!consulta.encuesta_id || w.encuesta_id === Number(consulta.encuesta_id))
    && (!consulta.grupo || (w.encuesta_id === null && w.grupo === consulta.grupo))
    && (!consulta.desde || w.recibido_en.slice(0, 10) >= consulta.desde)
    && (!consulta.hasta || w.recibido_en.slice(0, 10) <= consulta.hasta))
    .sort((a, b) => b.recibido_en.localeCompare(a.recibido_en));
}

function origenDemo(w) {
  return w.encuesta_id ? bd.encuestas.find((e) => e.id === w.encuesta_id)?.nombre : w.grupo;
}

function respuestasBandejaDemo(consulta) {
  const filas = filtrarBandejaDemo(consulta, 'flow');
  const columnas = ordenDeCamposDemo(filas.flatMap((f) => Object.keys(f.respuesta || {})));
  const celda = (v) => (Array.isArray(v) ? v.join(', ') : (v ?? ''));
  return { columnas, recortado: false, filas: filas.map((f) => ({
    id: f.id, recibido_en: f.recibido_en, telefono: f.telefono, token: f.flow_token,
    origen: origenDemo(f), mensaje: bd.mensajes.find((m) => m.id === f.encuesta_mensaje_id)?.nombre || null,
    id_persona: f.id_persona, inconsistencia: f.inconsistencia,
    campos: Object.fromEntries(columnas.map((c) => [c, celda((f.respuesta || {})[c])])) })) };
}

function resumenWhatsappDemo(encuestaId) {
  const ultimas = new Map();
  bd.whatsapp.filter((w) => w.tipo === 'flow' && w.encuesta_id === encuestaId && w.id_persona)
    .forEach((w) => ultimas.set(w.id_persona, w));
  const cargas = bd.cargas.filter((c) => c.encuesta_id === encuestaId && !c.provisoria).map((c) => c.id);
  const personas = [...ultimas.keys()];
  const nuevas = personas.filter((id) => !bd.vinculos.some(
    (v) => v.id_persona === id && cargas.includes(v.carga_id))).length;
  return { respuestas: bd.whatsapp.filter((w) => w.tipo === 'flow' && w.encuesta_id === encuestaId).length,
           personas: personas.length, nuevas, repetidas: personas.length - nuevas,
           inconsistencias: [...ultimas.values()].filter((w) => w.inconsistencia).length,
           sin_persona: 0, ultima: [...ultimas.values()].map((w) => w.recibido_en).sort().pop() || null,
           filas_demo: [...ultimas.values()] };
}

/* R-WA.6 — la demo no escribe un `.sav` de verdad: el «archivo» lleva el
   análisis ya hecho (lo que el servidor haría con `sav.analizar`) y las
   filas, y `POST /cargas/:id/analizar` y la ingesta lo reconocen. */
const MARCA_SAV_DEMO = 'demo-whatsapp-sav';
const aBase64 = (texto) => btoa(unescape(encodeURIComponent(texto)));
const deBase64 = (b64) => { try { return decodeURIComponent(escape(atob(b64))); } catch { return ''; } };

function savDeWhatsappDemo(encuestaId) {
  const resumen = resumenWhatsappDemo(encuestaId);
  if (!resumen.personas) throw new ErrorDemo('Esta encuesta no tiene respuestas de WhatsApp.', 404);
  const variables = [{ codigo: 'id_persona', texto: 'id_persona', texto_del_archivo: 'id_persona',
    tipo: 'abierta', opciones: null, valores: [], muestra: [], demografica_sugerida: null,
    tipo_identificador_sugerido: 'id_persona', orden: 0, avisos: [] }];
  const sinEtiqueta = [];
  const filas = resumen.filas_demo.map((w) => ({ id_persona: w.id_persona }));
  ordenDeCamposDemo(resumen.filas_demo.flatMap((w) => Object.keys(w.respuesta || {}))).forEach((campo) => {
    const d = FLOW_DEMO[campo] || { texto: null, tipo: 'abierta', opciones: {} };
    const base = { valores: [], muestra: [], demografica_sugerida: null,
                   tipo_identificador_sugerido: null, avisos: [] };
    if (d.tipo === 'multiple') {
      Object.entries(d.opciones).forEach(([id, titulo]) => {
        const codigo = `${campo}_${id}`;
        variables.push({ ...base, codigo, texto: `${d.texto}:${titulo}`,
          texto_del_archivo: `${d.texto}:${titulo}`, tipo: 'cerrada', opciones: { 1: titulo },
          orden: variables.length });
        resumen.filas_demo.forEach((w, i) => {
          filas[i][codigo] = (w.respuesta[campo] || []).includes(id) ? '1' : '';
        });
      });
      return;
    }
    const ids = Object.keys(d.opciones);
    variables.push({ ...base, codigo: campo, texto: d.texto || campo, texto_del_archivo: d.texto,
      tipo: d.tipo, opciones: ids.length
        ? Object.fromEntries(ids.map((id, n) => [String(n + 1), d.opciones[id]])) : null,
      orden: variables.length, avisos: d.texto ? [] : ['texto_vacio'] });
    if (!d.texto) sinEtiqueta.push({ codigo: campo, campo, motivo: 'pregunta' });
    resumen.filas_demo.forEach((w, i) => {
      const v = w.respuesta[campo];
      filas[i][campo] = ids.length ? String(ids.indexOf(v) + 1 || '') : (v ?? '');
    });
  });
  const analisis = { filas: filas.length, variables, candidatas_a_id: ['id_persona'],
    demograficas_sugeridas: [], campos_demograficos: [], calidad: null,
    avisos: sinEtiqueta.length ? [{ tipo: 'textos_a_revisar', variables: sinEtiqueta.map((s) => s.codigo),
      mensaje: `${sinEtiqueta.length} variable(s) tienen un texto dudoso —vacío, muy corto o `
        + 'truncado por SPSS—. El texto es lo que se vectoriza, así que conviene corregirlo '
        + 'antes de confirmar.' }] : [] };
  delete resumen.filas_demo;
  return { ...resumen, filas: filas.length, flows: ['7412880031'], sin_etiqueta: sinEtiqueta,
    nombre: `whatsapp_encuesta_${encuestaId}.sav`,
    avisos: sinEtiqueta.length ? [`${sinEtiqueta.length} variable(s) sin etiqueta: el Flow no dice `
      + 'su texto o el de alguna opción. Corregilas en la revisión antes de ingestar.'] : [],
    archivo_base64: aBase64(JSON.stringify({ [MARCA_SAV_DEMO]: true, analisis, filas })) };
}

function savDemo(base64) {
  const texto = deBase64(base64 || '');
  if (!texto.includes(MARCA_SAV_DEMO)) return null;
  try { return JSON.parse(texto); } catch { return null; }
}
