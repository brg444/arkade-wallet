import { formatBitcoinAmountParts, prettyBitcoinAmount } from '../lib/format'

/**
 * A Bitcoin amount with its trailing zeros quieter, so the significant digits
 * read first. The amount stays exact: 0.02450000 BTC shows every digit.
 */
export default function QuietZeros({ sats, unit }: { sats: number; unit: Parameters<typeof prettyBitcoinAmount>[1] }) {
  const parts = formatBitcoinAmountParts(sats, unit)
  const match = /^(.*\.\d*[1-9])(0+)$/.exec(parts.amount)
  if (!match) return <>{prettyBitcoinAmount(sats, unit)}</>
  return (
    <>
      {match[1]}
      <span className='quiet-zeros'>{match[2]}</span>
      {parts.unit ? ` ${parts.unit}` : null}
    </>
  )
}
