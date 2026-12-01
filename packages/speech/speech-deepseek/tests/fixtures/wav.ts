/** A canonical 16 kHz mono PCM16 WAV of `dataBytes` payload bytes. */
export function wav(dataBytes: number): Uint8Array {
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  const write = (text: string, offset: number): void => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index))
  }
  write('RIFF', 0)
  view.setUint32(4, 36 + dataBytes, true)
  write('WAVE', 8)
  write('fmt ', 12)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16_000, true)
  view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write('data', 36)
  view.setUint32(40, dataBytes, true)
  return bytes
}

/** One second of 16 kHz mono PCM16. */
export const SECOND_BYTES = 32_000
