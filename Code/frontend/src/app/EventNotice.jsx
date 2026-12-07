import { useEffect, useRef } from 'react';
import { event } from '../content/event.js';
import { formatEventClock, formatEventDate } from '../shared/countdown.js';
import './event-notice.css';

const noticeIcons = {
  announcement: 'm14 5 5-2v18l-5-2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h9V5Zm0 2v12M6 19l1 3h4l-1-3M22 9v6',
  calendar: 'M8 3v4m8-4v4M4 10h16M5 5h14a1 1 0 0 1 1 1v14H4V6a1 1 0 0 1 1-1Zm3 9h3m-3 3h7',
  stage: 'M8 21h8m-4-4v4M4 4h16v13H4V4Zm4 5h8m-6 3h4',
  qualification: 'M8 3h8v7a4 4 0 0 1-8 0V3Zm0 2H4v3a4 4 0 0 0 4 4m8-7h4v3a4 4 0 0 1-4 4m-4 2v6m-4 1h8',
  participation: 'M8 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-6 8v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m2-8a3 3 0 0 0 0-6m1 8a4 4 0 0 1 5 4v2',
  requirements: 'm12 3 8 3v6c0 4-3 7-8 10-5-3-8-6-8-10V6l8-3Zm-4 9 3 3 5-6',
};

function NoticeIcon({ kind }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={noticeIcons[kind]} />
  </svg>;
}

export default function EventNotice({ open, onClose }) {
  const dialog = useRef(null);

  useEffect(() => {
    if (open && !dialog.current.open) dialog.current.showModal();
    if (!open && dialog.current.open) dialog.current.close();
  }, [open]);

  return <dialog ref={dialog} className="event-notice" aria-labelledby="event-notice-title"
    aria-describedby="event-notice-intro" onClose={onClose}>
    <div className="event-notice-panel">
      <header className="event-notice-header">
        <div className="event-notice-heading">
          <span className="event-notice-icon"><NoticeIcon kind="announcement" /></span>
          <h2 id="event-notice-title">Important notice</h2>
        </div>
        <button type="button" className="event-notice-close" aria-label="Close important notice"
          autoFocus onClick={() => dialog.current.close()}>×</button>
      </header>
      <div className="event-notice-body">
        <p id="event-notice-intro">Due to the Christmas vacation period and requests received from several participating teams,
          We decided to conduct the <strong>Group Stage of all games entirely online.</strong></p>
        <p className="event-notice-deadline"><NoticeIcon kind="calendar" /><strong>Register by{' '}
          <time dateTime={event.registrationClosesAt}>
            {formatEventDate(event.registrationClosesAt)} at {formatEventClock(event.registrationClosesAt)}
          </time>{' '}(Sri Lanka time)</strong></p>
        <p className="event-notice-lead"><em>Please note the following arrangements</em></p>
        <ol className="event-notice-arrangements">
          <li>
            <span className="event-notice-item-icon"><NoticeIcon kind="stage" /></span>
            <div>
              <strong>Group Stage</strong>
              <p>All group stage matches will be conducted online.</p>
            </div>
          </li>
          <li>
            <span className="event-notice-item-icon"><NoticeIcon kind="qualification" /></span>
            <div>
              <strong>Qualification</strong>
              <p>The top 8 teams from each game will qualify for the physical event scheduled for <strong>19th December</strong></p>
            </div>
          </li>
          <li>
            <span className="event-notice-item-icon"><NoticeIcon kind="participation" /></span>
            <div>
              <strong>Online Participation at the Physical Event</strong>
              <p>During the physical event, a maximum of two members per team will be permitted to participate online.</p>
            </div>
          </li>
          <li>
            <span className="event-notice-item-icon"><NoticeIcon kind="requirements" /></span>
            <div>
              <strong>Online Participation Requirements</strong>
              <p>Teams requesting online participation must provide a valid reason and obtain prior approval.
                Discord hand cameras must remain switched on throughout the matches.</p>
            </div>
          </li>
        </ol>
        <p className="event-notice-thanks"><strong>Thank you.</strong></p>
      </div>
    </div>
    <footer className="event-notice-footer">
      <button type="button" className="event-notice-dismiss" onClick={() => dialog.current.close()}>Got it</button>
    </footer>
  </dialog>;
}
