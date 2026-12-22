import { useState } from 'react';
import { fmtDate, fmtDecimal, fmtInt, fmtVnd } from '../theme';
import DataTable from './DataTable';
import Tag from './Tag';

// Dùng chung cho "Hồ sơ chi tiết xe" và "Tra cứu biển số": theo dõi các kỳ bảo dưỡng (ODO làm
// sớm/trễ) + toàn bộ lịch sử BD/SC có thể mở xem đầy đủ chi tiết từng lượt.

// Lệch so với định mức: ODO thực tế - KM định mức (dương = làm TRỄ, âm = làm SỚM) — cùng ý nghĩa
// với cột "ODO quá hạn BD" của Sheet (Sheet lưu ngược dấu: định mức - thực tế).
function odoDeviation(r) {
  if (r.odo == null || r.odo_target == null) return null;
  return r.odo - r.odo_target;
}

function DeviationLabel({ value }) {
  if (value == null) return <span style={{ color: '#9aa1ab' }}>-</span>;
  if (value === 0) return <span style={{ color: '#16a34a', fontWeight: 600 }}>Đúng mốc</span>;
  const late = value > 0;
  return (
    <span style={{ color: late ? '#e5484d' : '#3b82f6', fontWeight: 600, whiteSpace: 'nowrap' }}>
      {late ? 'Trễ' : 'Sớm'} {fmtInt(Math.abs(value))} km
    </span>
  );
}

function ComplianceTag({ value }) {
  if (!value) return <span style={{ color: '#9aa1ab' }}>-</span>;
  const ok = value === 'Đúng định mức';
  return <Tag label={value} color={ok ? '#16a34a' : '#e5484d'} bg={ok ? '#dcfce7' : '#fee2e2'} />;
}

const multiline = { whiteSpace: 'pre-line' };

// Mục riêng theo dõi từng kỳ BẢO DƯỠNG: ODO định mức vs ODO thực tế làm, sớm/trễ bao nhiêu km,
// đánh giá Đúng/Sai định mức (theo cột "Kiểm tra" của Sheet) và khoảng cách so với kỳ trước.
// Tính cả lượt có "KM định mức" dù cột Nội dung ghi khác (Sheet có chỗ nhập nhầm "Sửa chữa" cho
// lượt bảo dưỡng định kỳ) — gắn nhãn "ghi là ..." để người nhập biết mà sửa lại trong Sheet.
function isMaintenanceCycle(r) {
  return r.work_type === 'Bảo dưỡng' || r.odo_target != null;
}

export function MaintenanceCycles({ records }) {
  const ascending = records
    .filter(isMaintenanceCycle)
    .sort((a, b) => String(a.entry_date).localeCompare(String(b.entry_date)));
  const rows = ascending
    .map((r, i) => {
      const prev = ascending[i - 1];
      const kmSincePrev = prev && r.odo != null && prev.odo != null ? r.odo - prev.odo : null;
      const daysSincePrev =
        prev && r.entry_date && prev.entry_date
          ? Math.round((new Date(r.entry_date.slice(0, 10)) - new Date(prev.entry_date.slice(0, 10))) / 86400000)
          : null;
      return { ...r, deviation: odoDeviation(r), kmSincePrev, daysSincePrev };
    })
    .reverse();

  const checked = rows.filter((r) => r.compliance_check);
  const ok = checked.filter((r) => r.compliance_check === 'Đúng định mức').length;
  const late = rows.filter((r) => r.deviation > 0);
  const early = rows.filter((r) => r.deviation < 0);
  const avg = (list) => (list.length ? Math.round(list.reduce((s, r) => s + Math.abs(r.deviation), 0) / list.length) : null);

  return (
    <div className="card" style={{ padding: 0 }}>
      <div style={{ padding: '16px 20px 8px' }}>
        <h4 style={{ marginBottom: 8 }}>Theo dõi các kỳ bảo dưỡng · ODO làm sớm / trễ</h4>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, fontSize: 12.5, color: '#5b636f' }}>
          <span>
            Số kỳ BD: <strong>{fmtInt(rows.length)}</strong>
          </span>
          <span>
            Đúng định mức:{' '}
            <strong style={{ color: '#16a34a' }}>
              {fmtInt(ok)}/{fmtInt(checked.length)}
              {checked.length ? ` (${Math.round((ok / checked.length) * 100)}%)` : ''}
            </strong>
          </span>
          <span>
            Làm trễ: <strong style={{ color: '#e5484d' }}>{fmtInt(late.length)} kỳ</strong>
            {late.length > 0 && ` · TB ${fmtInt(avg(late))} km`}
          </span>
          <span>
            Làm sớm: <strong style={{ color: '#3b82f6' }}>{fmtInt(early.length)} kỳ</strong>
            {early.length > 0 && ` · TB ${fmtInt(avg(early))} km`}
          </span>
        </div>
      </div>
      <DataTable
        emptyMessage="Xe chưa có kỳ bảo dưỡng nào trong dữ liệu"
        columns={[
          {
            key: 'entry_date',
            label: 'Ngày BD',
            render: (r) => (
              <>
                <div style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.entry_date)}</div>
                {r.work_type !== 'Bảo dưỡng' && (
                  <div style={{ fontSize: 10.5, color: '#b98a00' }} title="Cột Nội dung trong Sheet không ghi Bảo dưỡng">
                    ghi là: {r.work_type || 'trống'}
                  </div>
                )}
              </>
            ),
          },
          { key: 'odo_target', label: 'ODO định mức', align: 'right', render: (r) => fmtInt(r.odo_target) },
          { key: 'odo', label: 'ODO thực tế', align: 'right', render: (r) => fmtInt(r.odo) },
          { key: 'deviation', label: 'Sớm / trễ', align: 'right', render: (r) => <DeviationLabel value={r.deviation} /> },
          { key: 'compliance_check', label: 'Đánh giá', render: (r) => <ComplianceTag value={r.compliance_check} /> },
          {
            key: 'since',
            label: 'Cách kỳ trước',
            align: 'right',
            render: (r) =>
              r.kmSincePrev == null ? (
                '-'
              ) : (
                <span style={{ whiteSpace: 'nowrap' }}>
                  {fmtInt(r.kmSincePrev)} km · {fmtInt(r.daysSincePrev)} ngày
                </span>
              ),
          },
          {
            key: 'maintenance_category',
            label: 'Hạng mục',
            render: (r) => (
              <div style={{ ...multiline, minWidth: 240, maxWidth: 380 }}>{r.maintenance_category || r.detail || '-'}</div>
            ),
          },
          { key: 'garage', label: 'Gara', render: (r) => <span style={{ whiteSpace: 'nowrap' }}>{r.garage || '-'}</span> },
        ]}
        rows={rows}
      />
    </div>
  );
}

function DetailField({ label, children, wide }) {
  return (
    <div style={{ gridColumn: wide ? '1 / -1' : undefined, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 10.5, letterSpacing: '.04em', textTransform: 'uppercase', color: '#9aa1ab' }}>{label}</span>
      <span style={{ fontSize: 12.5, color: '#2b3038', ...multiline }}>{children || '-'}</span>
    </div>
  );
}

// Toàn bộ lịch sử BD/SC — mỗi lượt hiện ODO, bấm vào để xem đầy đủ mọi cột của Sheet.
export function RecordTimeline({ records }) {
  const [open, setOpen] = useState(() => new Set());
  const allOpen = records.length > 0 && open.size === records.length;
  const toggle = (id) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 }}>
        <h4>
          Lịch sử bảo dưỡng · sửa chữa{' '}
          <span style={{ fontSize: 12, fontWeight: 400, color: '#9aa1ab' }}>({fmtInt(records.length)} lượt)</span>
        </h4>
        {records.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: 12 }}
            onClick={() => setOpen(allOpen ? new Set() : new Set(records.map((r) => r.id)))}
          >
            {allOpen ? 'Thu gọn tất cả' : 'Mở chi tiết tất cả'}
          </button>
        )}
      </div>
      {records.length === 0 && <div style={{ fontSize: 13, fontStyle: 'italic', color: '#9aa1ab' }}>Chưa có lịch sử.</div>}
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {records.map((r) => {
          const expanded = open.has(r.id);
          return (
            <div key={r.id} style={{ display: 'flex', gap: 14 }}>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 'none' }}>
                <span style={{ width: 32, height: 32, borderRadius: '50%', background: '#eef4ff', display: 'grid', placeItems: 'center' }}>
                  <i className="ph-duotone ph-wrench" style={{ fontSize: 15, color: '#3b82f6' }} />
                </span>
                <span style={{ flex: 1, width: 2, background: '#eef0f3', margin: '2px 0' }} />
              </div>
              <div style={{ flex: 1, minWidth: 0, paddingBottom: 16 }}>
                <button
                  type="button"
                  onClick={() => toggle(r.id)}
                  style={{ all: 'unset', cursor: 'pointer', display: 'block', width: '100%' }}
                  title={expanded ? 'Thu gọn' : 'Xem toàn bộ chi tiết'}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ font: '600 13.5px var(--font-heading)' }}>
                      <i
                        className={`ph-bold ph-caret-${expanded ? 'down' : 'right'}`}
                        style={{ fontSize: 11, marginRight: 6, color: '#9aa1ab' }}
                      />
                      {r.work_type} — {r.detail || r.maintenance_category || ''}
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: '#e5484d', whiteSpace: 'nowrap' }}>
                      {r.cost != null ? fmtVnd(r.cost) : ''}
                    </span>
                  </div>
                  <div style={{ fontSize: 11.5, color: '#7a828e', marginLeft: 17 }}>
                    {fmtDate(r.entry_date)} · <strong style={{ color: '#2b3038' }}>ODO {fmtInt(r.odo)} km</strong>
                    {r.garage ? ` · ${r.garage}` : ''}
                    {r.odo_target != null && (
                      <>
                        {' · '}
                        <DeviationLabel value={odoDeviation(r)} />
                      </>
                    )}
                  </div>
                </button>
                {expanded && (
                  <div
                    style={{
                      marginTop: 10,
                      marginLeft: 17,
                      padding: 14,
                      background: '#f7f8fa',
                      borderRadius: 8,
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))',
                      gap: 12,
                    }}
                  >
                    <DetailField label="Nội dung">{r.work_type}</DetailField>
                    <DetailField label="Ngày vào xưởng">{fmtDate(r.entry_date)}</DetailField>
                    <DetailField label="Ngày dự kiến xong">{fmtDate(r.expected_finish_date)}</DetailField>
                    <DetailField label="Ngày ra xưởng">{fmtDate(r.exit_date)}</DetailField>
                    <DetailField label="Tổng giờ nằm xưởng">{r.total_hours != null ? `${fmtDecimal(r.total_hours)} giờ` : null}</DetailField>
                    <DetailField label="ODO">{r.odo != null ? `${fmtInt(r.odo)} km` : null}</DetailField>
                    <DetailField label="KM định mức BD">{r.odo_target != null ? `${fmtInt(r.odo_target)} km` : null}</DetailField>
                    <DetailField label="Sớm / trễ định mức">
                      <DeviationLabel value={odoDeviation(r)} />
                    </DetailField>
                    <DetailField label="Kiểm tra">
                      <ComplianceTag value={r.compliance_check} />
                    </DetailField>
                    <DetailField label="Chi phí">{r.cost != null ? fmtVnd(r.cost) : null}</DetailField>
                    <DetailField label="Gara">{r.garage}</DetailField>
                    <DetailField label="Bộ phận quản lý">{r.managing_department}</DetailField>
                    <DetailField label="Khu vực">{r.area}</DetailField>
                    <DetailField label="Tuần">{r.week}</DetailField>
                    <DetailField label="Hạng mục BTBD" wide>
                      {r.maintenance_category}
                    </DetailField>
                    <DetailField label="Chi tiết bảo dưỡng, sửa chữa" wide>
                      {r.detail}
                    </DetailField>
                    <DetailField label="Ghi chú" wide>
                      {r.note}
                    </DetailField>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
