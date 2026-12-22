import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchHealthScores, fetchVehicleLookup, fetchVehicles } from '../api';
import { useDataVersion } from '../dataVersion';
import {
  docStatusMeta,
  fmtDate,
  fmtInt,
  fmtVnd,
  healthBand,
  scheduleStatusMeta,
  vehicleStatusMeta,
} from '../theme';

function normalizePlate(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function findPlateInQuestion(question, vehicles) {
  const normalizedQuestion = normalizePlate(question);
  const fullMatches = vehicles.filter((vehicle) =>
    normalizedQuestion.includes(normalizePlate(vehicle.plate_number)),
  );
  if (fullMatches.length === 1) return { plate: fullMatches[0].plate_number };
  if (fullMatches.length > 1) return { matches: fullMatches };

  const suffixMatch =
    question.match(/(?:xe|biển\s*số|bks)\s*(?:là\s*)?(\d{3,6}(?:[.-]\d{2,3})?)/i) ||
    question.match(/^\s*(\d{3,6}(?:[.-]\d{2,3})?)\s*$/);
  if (!suffixMatch) return null;

  const suffix = normalizePlate(suffixMatch[1]);
  const suffixMatches = vehicles.filter((vehicle) =>
    normalizePlate(vehicle.plate_number).endsWith(suffix),
  );
  if (suffixMatches.length === 1) return { plate: suffixMatches[0].plate_number };
  if (suffixMatches.length > 1) return { matches: suffixMatches };
  return null;
}

function appendMaintenance(lines, result) {
  const schedule = result.maintenance_status;
  lines.push('Bảo dưỡng:');
  if (!schedule) {
    lines.push('- Chưa có dữ liệu lịch bảo dưỡng.');
    return;
  }

  if (schedule.next_maintenance_odo != null) {
    lines.push(`- Mốc kế tiếp: ${fmtInt(schedule.next_maintenance_odo)} km.`);
  }
  if (schedule.remaining_odo != null) {
    const remaining = schedule.remaining_odo;
    lines.push(
      remaining < 0
        ? `- Đã trễ ${fmtInt(Math.abs(remaining))} km so với mốc.`
        : `- Còn ${fmtInt(remaining)} km đến kỳ.`,
    );
  }
  lines.push(`- Tình trạng: ${scheduleStatusMeta(schedule.schedule_status).label}.`);
  if (schedule.note) lines.push(`- Ghi chú: ${schedule.note}`);
}

function appendDocuments(lines, result) {
  lines.push('Giấy tờ:');
  if (!result.documents.length) {
    lines.push('- Chưa có thông tin giấy tờ trong dữ liệu.');
    return;
  }
  result.documents.forEach((document) => {
    lines.push(
      `- ${document.doc_type}: ${docStatusMeta(document.doc_status).label}${
        document.expiry_raw ? `, hạn ${fmtDate(document.expiry_raw)}` : ''
      }.`,
    );
  });
}

function appendHistory(lines, records) {
  const totalCost = records.reduce((sum, record) => sum + (Number(record.cost) || 0), 0);
  const newestFirst = [...records].sort((a, b) =>
    String(b.exit_date || b.entry_date || '').localeCompare(
      String(a.exit_date || a.entry_date || ''),
    ),
  );

  lines.push(`Lịch sử bảo dưỡng/sửa chữa: ${fmtInt(records.length)} lượt.`);
  lines.push(`- Tổng chi phí ghi nhận: ${fmtVnd(totalCost)}.`);
  if (!newestFirst.length) {
    lines.push('- Chưa có lịch sử trong dữ liệu.');
    return;
  }

  newestFirst.slice(0, 3).forEach((record) => {
    const details = [
      fmtDate(record.exit_date || record.entry_date),
      record.work_type,
      record.detail,
      record.garage,
      record.cost == null ? null : fmtVnd(record.cost),
    ].filter(Boolean);
    lines.push(`- ${details.join(' · ')}`);
  });
}

function createAnswer(question, result, health) {
  const vehicle = result.vehicle;
  const lowerQuestion = question.toLocaleLowerCase('vi');
  const asksMaintenance = /bảo dưỡng|bảo trì|kỳ bd|định mức|odo|km còn|đến kỳ|trễ hạn/.test(lowerQuestion);
  const asksDocuments = /giấy tờ|đăng kiểm|bảo hiểm|hết hạn|còn hạn|phù hiệu|đường bộ/.test(lowerQuestion);
  const asksHistory = /lịch sử|sửa chữa|chi phí|tổng tiền|gara|mấy lần|bao nhiêu lần/.test(lowerQuestion);
  const asksHealth = /điểm sức khỏe|sức khỏe|đánh giá/.test(lowerQuestion);
  const asksSpecific = asksMaintenance || asksDocuments || asksHistory || asksHealth;
  const vehicleName = [vehicle.brand, vehicle.vehicle_model, vehicle.load_capacity]
    .filter(Boolean)
    .join(' ');
  const lines = [
    `Hồ sơ xe ${vehicle.plate_number}${vehicleName ? ` · ${vehicleName}` : ''}`,
    `Trạng thái: ${vehicleStatusMeta(vehicle.status).label}.`,
  ];

  if (vehicle.manager_unit) lines.push(`Bộ phận quản lý: ${vehicle.manager_unit}.`);
  if (vehicle.fleet_team) lines.push(`Đội xe: ${vehicle.fleet_team}.`);
  if (vehicle.manufacture_year) lines.push(`Năm sản xuất: ${vehicle.manufacture_year}.`);
  if (vehicle.odo != null) lines.push(`ODO ghi nhận: ${fmtInt(vehicle.odo)} km.`);

  if (asksHealth) {
    lines.push('Điểm sức khỏe:');
    if (!health) {
      lines.push('- Chưa có điểm sức khỏe trong dữ liệu.');
    } else {
      const band = healthBand(health.score);
      lines.push(`- ${fmtInt(health.score)}/100 · ${band.label}.`);
      lines.push(`- ${fmtInt(health.repair_count)} lượt · tổng chi phí ${fmtVnd(health.total_cost)}.`);
    }
  }
  if (asksMaintenance || !asksSpecific) appendMaintenance(lines, result);
  if (asksDocuments || !asksSpecific) appendDocuments(lines, result);
  if (asksHistory || !asksSpecific) appendHistory(lines, result.recent_records || []);

  return lines.join('\n');
}

function AssistantMessage({ message }) {
  const isUser = message.role === 'user';
  return (
    <div
      style={{
        alignSelf: isUser ? 'flex-end' : 'flex-start',
        maxWidth: '90%',
        padding: '10px 12px',
        borderRadius: 12,
        background: isUser ? '#eaf1ff' : '#f3f5f8',
        color: '#273142',
        fontSize: 13,
        lineHeight: 1.55,
        whiteSpace: 'pre-line',
        overflowWrap: 'anywhere',
      }}
    >
      {message.text}
      {message.plate && (
        <div style={{ marginTop: 8 }}>
          <Link className="plate-link" to={`/fleet/xe/${encodeURIComponent(message.plate)}`}>
            Mở hồ sơ xe
          </Link>
        </div>
      )}
    </div>
  );
}

export default function FleetAssistant() {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Xin chào! Hãy nhập biển số và điều bạn muốn tra cứu. Ví dụ: “51H-123.45 còn bao nhiêu km tới kỳ bảo dưỡng?”',
    },
  ]);
  const [vehicles, setVehicles] = useState(null);
  const [sending, setSending] = useState(false);
  const inputRef = useRef(null);
  const bottomRef = useRef(null);
  const dataVersion = useDataVersion();

  useEffect(() => {
    setVehicles(null);
  }, [dataVersion]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, sending]);

  async function submitQuestion(event) {
    event.preventDefault();
    const text = question.trim();
    if (!text || sending) return;

    setQuestion('');
    setSending(true);
    setMessages((current) => [
      ...current,
      { id: `${Date.now()}-user`, role: 'user', text },
    ]);

    try {
      const currentVehicles = vehicles || (await fetchVehicles());
      if (!vehicles) setVehicles(currentVehicles);
      const match = findPlateInQuestion(text, currentVehicles);
      if (!match) {
        setMessages((current) => [
          ...current,
          {
            id: `${Date.now()}-assistant`,
            role: 'assistant',
            text: 'Mình chưa nhận diện được biển số. Hãy nhập đủ biển số, hoặc ghi “xe” kèm 3–6 số cuối.',
          },
        ]);
        return;
      }
      if (match.matches) {
        setMessages((current) => [
          ...current,
          {
            id: `${Date.now()}-assistant`,
            role: 'assistant',
            text: `Có nhiều xe khớp với thông tin này: ${match.matches
              .slice(0, 8)
              .map((vehicle) => vehicle.plate_number)
              .join(', ')}. Vui lòng nhập biển số đầy đủ hơn.`,
          },
        ]);
        return;
      }

      const result = await fetchVehicleLookup(match.plate);
      const asksHealth = /điểm sức khỏe|sức khỏe|đánh giá/.test(text.toLocaleLowerCase('vi'));
      const scores = asksHealth ? await fetchHealthScores() : [];
      const health = scores.find((score) => score.plate_number === result.vehicle.plate_number);
      setMessages((current) => [
        ...current,
        {
          id: `${Date.now()}-assistant`,
          role: 'assistant',
          text: createAnswer(text, result, health),
          plate: result.vehicle.plate_number,
        },
      ]);
    } catch (error) {
      setMessages((current) => [
        ...current,
        {
          id: `${Date.now()}-assistant`,
          role: 'assistant',
          text: `Không tra cứu được dữ liệu: ${error.message}`,
        },
      ]);
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      {open && (
        <section
          aria-label="Trợ lý tra cứu đội xe"
          style={{
            position: 'fixed',
            right: 20,
            bottom: 76,
            zIndex: 70,
            display: 'flex',
            flexDirection: 'column',
            width: 'min(420px, calc(100vw - 32px))',
            height: 'min(620px, calc(100vh - 100px))',
            minHeight: 320,
            overflow: 'hidden',
            border: '1px solid #dfe3e8',
            borderRadius: 16,
            background: '#fff',
            boxShadow: '0 16px 48px rgba(20, 24, 38, .2)',
          }}
        >
          <header
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '13px 16px',
              borderBottom: '1px solid #edf0f4',
            }}
          >
            <div>
              <div style={{ font: '700 14px var(--font-heading)', color: '#273142' }}>Trợ lý tra cứu đội xe</div>
              <div style={{ marginTop: 3, fontSize: 11, color: '#7a828e' }}>
                Phân tích dữ liệu hiện có · Không gửi ra ngoài
              </div>
            </div>
            <button
              type="button"
              aria-label="Đóng trợ lý"
              onClick={() => setOpen(false)}
              style={closeButtonStyle}
            >
              <i className="ph-bold ph-x" />
            </button>
          </header>

          <div
            role="log"
            aria-live="polite"
            style={{
              display: 'flex',
              flex: 1,
              flexDirection: 'column',
              gap: 10,
              minHeight: 0,
              overflowY: 'auto',
              padding: 14,
            }}
          >
            {messages.map((message) => (
              <AssistantMessage key={message.id} message={message} />
            ))}
            {sending && (
              <div style={{ alignSelf: 'flex-start', color: '#7a828e', fontSize: 12 }}>
                Đang tra cứu dữ liệu...
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          <form
            onSubmit={submitQuestion}
            style={{
              display: 'flex',
              gap: 8,
              padding: 12,
              borderTop: '1px solid #edf0f4',
            }}
          >
            <input
              ref={inputRef}
              className="input"
              aria-label="Nhập biển số và câu hỏi"
              placeholder="Biển số và câu hỏi..."
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              disabled={sending}
            />
            <button
              type="submit"
              className="btn btn-primary"
              aria-label="Gửi câu hỏi"
              disabled={!question.trim() || sending}
              style={{ flex: 'none' }}
            >
              <i className="ph-bold ph-paper-plane-right" />
            </button>
          </form>
        </section>
      )}
      <button
        type="button"
        aria-label={open ? 'Đóng trợ lý tra cứu đội xe' : 'Mở trợ lý tra cứu đội xe'}
        title="Trợ lý tra cứu đội xe"
        onClick={() => setOpen((current) => !current)}
        style={{
          position: 'fixed',
          right: 20,
          bottom: 20,
          zIndex: 70,
          display: 'grid',
          width: 48,
          height: 48,
          placeItems: 'center',
          border: 'none',
          borderRadius: '50%',
          background: '#3b6df0',
          color: '#fff',
          boxShadow: '0 5px 16px rgba(59, 109, 240, .35)',
          cursor: 'pointer',
        }}
      >
        <i className={`ph-duotone ${open ? 'ph-x' : 'ph-chat-circle-dots'}`} style={{ fontSize: 22 }} />
      </button>
    </>
  );
}

const closeButtonStyle = {
  display: 'grid',
  width: 30,
  height: 30,
  flex: 'none',
  placeItems: 'center',
  border: '1px solid #e3e7ed',
  borderRadius: 8,
  background: '#fff',
  color: '#6b7280',
  cursor: 'pointer',
};
