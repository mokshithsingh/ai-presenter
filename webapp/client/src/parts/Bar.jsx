import { progressOf } from '../format.js';

export const Bar = ({ percent, label, done }) => (
  <span className={done ? 'bar done' : 'bar'} role="progressbar" aria-label={label} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
    <span style={{ width: `${percent}%` }} />
  </span>
);

/** The bar of a presentation that is being prepared. */
export function PreparingBar({ progress }) {
  const { label, percent } = progressOf(progress);
  return percent === undefined ? null : <Bar percent={percent} label={label} />;
}
