export function Problem({ error, retry }) {
  return (
    <div className="panel problem" role="alert">
      <p>{error.message}</p>
      {retry && <button type="button" className="btn" onClick={retry}>Try again</button>}
    </div>
  );
}
