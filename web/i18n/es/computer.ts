import { MAC_DRIVER_APP } from "../../../shared/computer-setup.ts";
import type { Messages } from "../en/index.ts";

export const computer: Messages["computer"] = {
  title: "Control del equipo",
  intro:
    "Experimental: sigue evolucionando y puede tener fallos. Los agentes ven las aplicaciones abiertas en este equipo, y hacen clic y escriben en ellas en segundo plano. Te piden permiso una vez por aplicación en cada conversación. Los agentes que trabajan en un sandbox o en una sala no lo tienen.",
  unsupported: "No hay ninguna versión de cua-driver para este sistema, así que los agentes no pueden controlar este equipo.",
  setUp: (megabytes) => `Configurar (descarga ${megabytes} MB)`,
  tryAgain: "Reintentar",
  about: "Descarga cua-driver, un programa de código abierto. No envía datos de uso ni se actualiza solo.",
  settingUp: "Configurando el control del equipo",
  downloading: (done, total) => `Descargando: ${done} de ${total} MB`,
  cancel: "Cancelar",
  grantsTitle: "Permisos en macOS",
  grants: { accessibility: "Accesibilidad", screenRecording: "Grabación de pantalla" },
  grantsNewMac: {
    accessibility: "Anulación de las protecciones del sistema y las apps",
    screenRecording: "Grabación de pantalla y del audio del sistema",
  },
  grantsFor: { accessibility: "para hacer clic y escribir", screenRecording: "para ver las ventanas" },
  given: "Permitido",
  missing: "Falta",
  openSystemSettings: "Abrir en Ajustes del Sistema",
  openSystemSettingsFor: (grant) => `Abrir ${grant} en Ajustes del Sistema`,
  addByHand: `macOS no lo pregunta por sí solo, así que debes añadir ${MAC_DRIVER_APP} a las dos listas de abajo.`,
  copyPath: "Copiar ruta",
  showDriver: "Mostrar en el Finder",
  pickDriverHint: `En el selector de archivos de macOS, pulsa ⌘⇧G y pega la ruta, o arrastra ${MAC_DRIVER_APP} desde el Finder.`,
  grantSteps: {
    accessibility: [
      `Ábrelo arriba, haz clic en + (y luego en “Seleccionar app…” si se abre un menú) y elige ${MAC_DRIVER_APP}.`,
      "Elige “Seleccionar apps” para que macOS lo limite a apps concretas (“Preguntar primero” o “Siempre”), o “Anular protecciones del sistema” (confirmando hasta “Permitir anular las protecciones del sistema y las apps”) para que pueda controlar cualquier app que permitas en Mirador.",
    ],
    screenRecording: [
      "Ábrelo arriba y haz clic en el + debajo de la lista superior (“Grabación de pantalla y del audio del sistema”, no en el de “Solo grabación del audio del sistema” de abajo).",
      `Elige ${MAC_DRIVER_APP} y comprueba que su interruptor esté activado.`,
    ],
  },
  firstLookPrompt: `La primera vez que un agente mira una ventana, macOS pregunta una vez si ${MAC_DRIVER_APP} puede acceder directamente a tu pantalla sin pasar por el selector de ventanas privadas: haz clic en “Permitir”.`,
  turnOnDriver: `Abre la lista con el botón de arriba y activa ${MAC_DRIVER_APP}. Si no está en la lista, añádelo con +.`,
  movesOn: "Esta página avanza sola en cuanto ambos estén permitidos.",
  allow: "Los agentes pueden controlar este equipo",
  states: { ready: "Listo", checking: "Comprobando…", off: "Desactivado", problem: "No funciona" },
  caution:
    "Pedirte permiso protege de los errores, pero no es una barrera de seguridad: mientras esté configurado, un agente que se ejecuta fuera de un sandbox también puede usarlo desde su shell sin que Mirador te pregunte.",
  remove: "Quitar",
  confirmRemove: "¿Quitar?",
  confirmRemoveHint: "Haz clic otra vez para quitarlo",
  removeHint: "Elimina el programa descargado.",
  removeHintMac: "Elimina el programa descargado. Los permisos que le diste en macOS se retiran en Ajustes del Sistema.",
  card: {
    control: (app) => `Controlar ${app}`,
    controlHint: "El agente ve las ventanas de la aplicación, y hace clic y escribe en ellas en segundo plano. Mientras tanto puedes trabajar en otras aplicaciones.",
    reach: {
      terminal: "Es una terminal, así que el agente puede ejecutar cualquier comando en ella.",
      browser: "Es un navegador, así que el agente puede usar los sitios donde tienes la sesión iniciada.",
    },
    foreground: (app) => `Traer ${app} al frente`,
    foregroundHint: "Esto no funciona en segundo plano. El agente usa tu ratón y tu teclado, y la aplicación pasa al frente.",
    options: {
      conversation: "Permitir en esta conversación",
      turn: "Permitir hasta que termine el turno",
      once: "Permitir una vez",
      deny: "Denegar",
    },
  },
  yolo: "YOLO del equipo",
};
