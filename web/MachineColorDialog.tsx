import type { Machine, Pastel } from "../shared/model.ts";
import { ColorSwatches } from "./ColorSwatches.tsx";
import { connection } from "./connection.ts";
import { t } from "./i18n/index.ts";
import { Modal } from "./Palette.tsx";

const words = t.shell.machines;

/** Colours a machine joined as a person, whose rooms' marks take the colour. */
export function MachineColorDialog({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const choose = (color: Pastel | null) => {
    connection.send({ type: "machine.set-color", machineId: machine.id, color });
    onClose();
  };
  return (
    <Modal label={words.colourOf(machine.name)} className="machine-color" onClose={onClose} closesOnEscape>
      <h2>{words.colourOf(machine.name)}</h2>
      <ColorSwatches label={words.colourOf(machine.name)} chosen={machine.color} onChoose={choose} />
    </Modal>
  );
}
