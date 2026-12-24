export const SlidePicture = ({ id, base = `/api/presentations/${id}`, n = 1, title = '', empty }) => (empty ? <span className="slide-picture" /> : (
  <img className="slide-picture" src={`${base}/slides/${n}/image`} alt={title} loading="lazy" width="1920" height="1080" />
));
