import { useEffect, useState } from 'react';

// Ô nhập ngày luôn theo định dạng dd/mm/yyyy — <input type="date"> của trình duyệt hiển thị
// theo ngôn ngữ máy người xem (máy tiếng Anh ra mm/dd/yyyy), không ép được qua HTML.
// `value`/`onChange` vẫn dùng chuẩn yyyy-mm-dd như input date gốc để không phải sửa nơi gọi.
function toDisplay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

function toIso(text) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim());
  if (!m) return null;
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null; // VD 31/02
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export default function DateInput({ value, onChange, style }) {
  const [text, setText] = useState(toDisplay(value));
  useEffect(() => setText(toDisplay(value)), [value]);

  function commit(next) {
    setText(next);
    if (!next.trim()) onChange('');
    else {
      const iso = toIso(next);
      if (iso) onChange(iso);
    }
  }

  const invalid = text.trim() !== '' && !toIso(text);
  return (
    <input
      type="text"
      inputMode="numeric"
      className="input"
      placeholder="dd/mm/yyyy"
      value={text}
      onChange={(e) => commit(e.target.value)}
      title={invalid ? 'Nhập theo dạng dd/mm/yyyy' : undefined}
      style={{ ...style, borderColor: invalid ? '#e5484d' : undefined }}
    />
  );
}
