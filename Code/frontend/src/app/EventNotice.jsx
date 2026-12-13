import { useEffect, useRef, useState } from 'react';
import { event } from '../content/event.js';
import { countdownAt, deadlineTime, formatEventClock, formatEventDate } from '../shared/countdown.js';
import './event-notice.css';

const arrangements = [
  { title: 'Group stage', text: <>All group stage matches will be conducted online.</> },
  { title: 'Qualification', text: <><strong>Qualifying teams from each game</strong> will advance to the physical event scheduled for <strong>19th December.</strong></> },
  { title: 'Online participation at the physical event', text: <>During the physical event, a maximum of <strong>two members per team</strong> will be permitted to participate online.</> },
  { title: 'Online participation requirements', text: <>Teams requesting online participation must provide a valid reason and obtain <strong>prior approval.</strong> Discord hand cameras must remain switched on throughout the matches.</> },
];

export default function EventNotice({ open, onClose, deadline = event.registrationClosesAt }) {
  const dialog = useRef(null);
  const [pageSize, setPageSize] = useState(4);
  const [page, setPage] = useState(0);
  const pages = Math.ceil(arrangements.length / pageSize);
  const registrationClosed = countdownAt(deadlineTime(deadline), Date.now()).state === 'closed';

  useEffect(() => {
    const compact = matchMedia('(max-width: 599px), (max-height: 560px), (max-width: 699px) and (max-height: 640px)');
    const short = matchMedia('(max-width: 599px) and (max-height: 540px)');
    function updateLayout() {
      setPageSize(short.matches ? 1 : compact.matches ? 2 : 4);
      setPage(0);
    }
    updateLayout();
    compact.addEventListener('change', updateLayout);
    short.addEventListener('change', updateLayout);
    return () => {
      compact.removeEventListener('change', updateLayout);
      short.removeEventListener('change', updateLayout);
    };
  }, []);

  useEffect(() => {
    if (open && !dialog.current.open) {
      setPage(0);
      dialog.current.showModal();
    }
    if (!open && dialog.current.open) dialog.current.close();
  }, [open]);

  return <dialog ref={dialog} className="event-notice" aria-labelledby="event-notice-title"
    aria-describedby="event-notice-intro" onClose={onClose}>
    <header className="event-notice-header">
      <div className="event-notice-heading">
        <span className="event-notice-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="m14 5 5-2v18l-5-2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h9V5Zm0 2v12M6 19l1 3h4l-1-3M22 9v6" />
          </svg>
        </span>
        <h2 id="event-notice-title">Important notice</h2>
      </div>
      <button type="button" className="event-notice-close" aria-label="Close important notice"
        autoFocus onClick={() => dialog.current.close()}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      </button>
    </header>
    <p id="event-notice-intro" hidden={page > 0}>
      Due to the Christmas vacation period and requests received from several participating teams,
      we decided to conduct the <strong>group stage of all games entirely online.</strong>
    </p>
    <div className="event-notice-deadline">
      <span>{registrationClosed ? 'Registration closed' : 'Register by'}</span>
      <time dateTime={deadline}>
        {formatEventDate(deadline)} · {formatEventClock(deadline)}
      </time>
      <small>Sri Lanka time</small>
    </div>
    <ol className="event-notice-arrangements" start={page * pageSize + 1} aria-live="polite" aria-atomic="true">
      {arrangements.slice(page * pageSize, (page + 1) * pageSize).map((item, index) => <li key={item.title}>
        <span className="event-notice-number" aria-hidden="true">0{page * pageSize + index + 1}</span>
        <div>
          <h3>{item.title}</h3>
          <p>{item.text}</p>
        </div>
      </li>)}
    </ol>
    <footer className="event-notice-footer">
      {pages > 1 ? <div className="event-notice-progress">
        <button type="button" className="event-notice-back" disabled={page === 0} onClick={() => setPage(page - 1)}>Back</button>
        <span aria-label={`Page ${page + 1} of ${pages}`}>{page + 1} / {pages}</span>
      </div> : <span className="event-notice-thanks">Thank you.</span>}
      <button type="button" className="event-notice-dismiss" onClick={() => {
        if (page + 1 < pages) setPage(page + 1);
        else dialog.current.close();
      }}>{page + 1 < pages ? 'Next' : 'Got it'}<span aria-hidden="true">{page + 1 < pages ? ' →' : ' ✓'}</span></button>
    </footer>
  </dialog>;
}
