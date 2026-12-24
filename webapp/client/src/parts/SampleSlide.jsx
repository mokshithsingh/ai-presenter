// Drawn stand-ins for slides, used only by the demo on the public pages.
const Bar = ({ w, h, c = '#9aa4b2' }) => <span style={{ width: w, height: h, borderRadius: '.5cqw', background: c }} />;

export function SampleSlide({ kind, title }) {
  return (
    <div className="sample">
      <div className="sample-inner">
        {title ? <div className="sample-title">{title}</div> : <div className="sample-lines"><Bar w="58%" h="3.4cqw" c="#1c2129" /><Bar w="34%" h="1.6cqw" /></div>}
        {kind === 'bars' && (
          <div className="sample-bars">
            {[38, 52, 46, 70, 64, 88, 76].map((h, i) => <span key={h} style={{ height: `${h}%`, background: i === 5 ? '#c3a6ff' : '#c9d1dc' }} />)}
          </div>
        )}
        {kind === 'cards' && (
          <div className="sample-cards">
            {['#7ee0b5', '#ffb547', '#c3a6ff'].map((c) => (
              <div key={c}><span className="sample-spot" style={{ background: c }} /><Bar w="80%" h="1.6cqw" c="#1c2129" /><Bar w="95%" h="1.2cqw" /><Bar w="70%" h="1.2cqw" /></div>
            ))}
          </div>
        )}
        {kind === 'flow' && (
          <div className="sample-flow">
            {['Slides', 'Documents', 'Script', 'Voice'].map((label) => <div key={label}>{label}</div>)}
          </div>
        )}
      </div>
    </div>
  );
}
