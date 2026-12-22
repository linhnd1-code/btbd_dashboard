import { useEffect, useMemo, useRef, useState } from 'react';
import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';
import {
  fetchMaintenanceSchedule,
  fetchReports,
  fetchVehicles,
  fetchWeeklySnapshots,
  fetchMonthlySnapshots,
  rerunWeeklySnapshot,
  rerunMonthlySnapshot,
} from '../api';
import { fmtDate, fmtDateTime, fmtInt, fmtMonthLabel, vehicleStatusMeta } from '../theme';
import Bars from '../components/Bars';
import DataTable from '../components/DataTable';
import Donut from '../components/Donut';
import GroupedBars from '../components/GroupedBars';
import KpiCard from '../components/KpiCard';
import Loading from '../components/Loading';
import { exportCsv } from '../csvExport';
import { useDataVersion } from '../dataVersion';
import { useAuth } from '../auth/AuthContext';
import { IS_STATIC } from '../staticSnapshot';

function dateInputValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function summarizeRange(reportData) {
  const summary = {
    total_cost: 0,
    count: 0,
    maintenance_count: 0,
    repair_count: 0,
    battery_count: 0,
    tire_count: 0,
    other_count: 0,
    roadside_count: 0,
    leak_repair_count: 0,
    category_costs: {},
    category_counts: {},
    garage_costs: {},
    garage_counts: {},
  };
  const categories = new Map();
  const categoryRecords = {};
  const maintenanceRecords = [];
  const roadsideRecords = [];
  const leakRecords = [];

  reportData.rows.forEach((row) => {
    summary.total_cost += row.total_cost || 0;
    summary.count += row.count || 0;
    summary.maintenance_count += row.maintenance_count || 0;
    summary.repair_count += row.repair_count || 0;
    summary.battery_count += row.battery_count || 0;
    summary.tire_count += row.tire_count || 0;
    summary.other_count += row.other_count || 0;
    summary.roadside_count += row.roadside_count || 0;
    summary.leak_repair_count += row.leak_repair_count || 0;
    Object.entries(row.category_costs || {}).forEach(([name, value]) => {
      summary.category_costs[name] = (summary.category_costs[name] || 0) + value;
    });
    Object.entries(row.category_counts || {}).forEach(([name, value]) => {
      summary.category_counts[name] = (summary.category_counts[name] || 0) + value;
    });
    Object.entries(row.garage_costs || {}).forEach(([name, value]) => {
      summary.garage_costs[name] = (summary.garage_costs[name] || 0) + value;
    });
    Object.entries(row.garage_counts || {}).forEach(([name, value]) => {
      summary.garage_counts[name] = (summary.garage_counts[name] || 0) + value;
    });
  });
  Object.values(reportData.details).forEach((detail) => {
    detail.categories.forEach((category) => {
      const current = categories.get(category.label) || { label: category.label, count: 0, total_cost: 0 };
      current.count += category.count || 0;
      current.total_cost += category.total_cost || 0;
      categories.set(category.label, current);
    });
    Object.entries(detail.category_records || {}).forEach(([name, rows]) => {
      if (!categoryRecords[name]) categoryRecords[name] = [];
      categoryRecords[name].push(...rows);
    });
    maintenanceRecords.push(...detail.maintenance_records);
    roadsideRecords.push(...detail.roadside_records);
    leakRecords.push(...detail.leak_records);
  });
  const newestFirst = (a, b) =>
    String(b.exit_date || b.entry_date || '').localeCompare(String(a.exit_date || a.entry_date || ''));
  maintenanceRecords.sort(newestFirst);
  roadsideRecords.sort(newestFirst);
  leakRecords.sort(newestFirst);

  return {
    summary,
    details: {
      categories: [...categories.values()],
      category_records: categoryRecords,
      maintenance_records: maintenanceRecords,
      roadside_records: roadsideRecords,
      leak_records: leakRecords,
    },
  };
}

function summarizeVehicles(vehicles, field) {
  const uniqueVehicles = new Map();
  vehicles.forEach((vehicle) => {
    if (vehicle.plate_number) uniqueVehicles.set(vehicle.plate_number, vehicle);
  });
  const total = uniqueVehicles.size;
  const counts = new Map();
  uniqueVehicles.forEach((vehicle) => {
    const label = String(vehicle[field] || '').trim() || 'Chưa phân loại';
    counts.set(label, (counts.get(label) || 0) + 1);
  });
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count, percent: total ? (count / total) * 100 : 0 }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'));
}

function countCategoryVehicles(details, category) {
  const records = details?.category_records?.[category] || [];
  return new Set(records.map((record) => record.plate_number).filter(Boolean)).size;
}

function VehicleDistributionTable({ title, rows }) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const displayRows = [
    ...rows,
    { id: `total-${title}`, label: 'Tổng số xe', count: total, percent: total ? 100 : 0, isTotal: true },
  ];

  return (
    <div className="card" style={{ padding: 0, minWidth: 0 }}>
      <h3 style={{ padding: '16px 18px 0', margin: 0, fontSize: 15 }}>{title}</h3>
      <DataTable
        columns={[
          {
            key: 'label',
            label: title,
            render: (row) => <strong style={{ fontWeight: row.isTotal ? 700 : 400 }}>{row.label}</strong>,
          },
          {
            key: 'count',
            label: 'Số xe',
            align: 'right',
            render: (row) => <strong style={{ fontWeight: row.isTotal ? 700 : 400 }}>{fmtInt(row.count)}</strong>,
          },
          {
            key: 'percent',
            label: 'Tỷ trọng',
            align: 'right',
            render: (row) => (
              <strong style={{ fontWeight: row.isTotal ? 700 : 400 }}>
                {row.percent.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}%
              </strong>
            ),
          },
        ]}
        rows={displayRows}
        emptyMessage="Chưa có dữ liệu xe"
      />
    </div>
  );
}

function isoWeekLabel(date) {
  const thursday = new Date(date.getTime());
  const weekday = (thursday.getUTCDay() + 6) % 7;
  thursday.setUTCDate(thursday.getUTCDate() - weekday + 3);
  const weekYear = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(weekYear, 0, 4));
  const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstWeekday + 3);
  const week = 1 + Math.round((thursday - firstThursday) / 604800000);
  return `${weekYear}-W${String(week).padStart(2, '0')}`;
}

function shiftPeriod(label, period, offset) {
  if (period === 'month') {
    const [year, month] = label.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1 + offset, 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const [year, week] = label.split('-W').map(Number);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const firstMonday = new Date(
    Date.UTC(year, 0, 4 - ((jan4.getUTCDay() + 6) % 7) + (week - 1 + offset) * 7),
  );
  return isoWeekLabel(firstMonday);
}

function comparisonWindow(reportData, period, selected) {
  if (!reportData || period === 'range' || !selected) return [];
  const byPeriod = new Map(reportData.rows.map((row) => [row.label, row]));
  return [-3, -2, -1, 0].map((offset) => {
    const label = shiftPeriod(selected, period, offset);
    const makeEmptyRow = (periodLabel) => ({
      label: periodLabel,
      count: 0,
      total_cost: 0,
      vehicle_count: 0,
      category_costs: {},
      category_counts: {},
      department_costs: {},
      garage_costs: {},
      garage_counts: {},
      maintenance_count: 0,
      repair_count: 0,
      battery_count: 0,
      tire_count: 0,
      other_count: 0,
      roadside_count: 0,
      leak_repair_count: 0,
    });
    const row = byPeriod.get(label) || makeEmptyRow(label);
    const previousLabel = shiftPeriod(label, period, -1);
    return {
      ...row,
      previous: byPeriod.get(previousLabel) || makeEmptyRow(previousLabel),
    };
  });
}

function formatPeriodLabel(label, period) {
  if (period === 'month') return fmtMonthLabel(label);
  const match = String(label).match(/^(\d{4})-W(\d{2})$/);
  return match ? `Tuần ${match[2]}/${match[1]}` : label;
}

function TrendValue({ value, previous, formatValue }) {
  const current = Number(value) || 0;
  const prior = Number(previous) || 0;
  const difference = current - prior;
  const percent =
    prior === 0
      ? current === 0
        ? '0%'
        : 'Mới'
      : `${Math.abs((difference / Math.abs(prior)) * 100).toLocaleString('vi-VN', {
          maximumFractionDigits: 1,
        })}%`;
  const direction = difference > 0 ? 'up' : difference < 0 ? 'down' : 'same';
  const color = direction === 'up' ? '#16a34a' : direction === 'down' ? '#e5484d' : '#8b929c';
  const icon = direction === 'up' ? 'ph-arrow-up-right' : direction === 'down' ? 'ph-arrow-down-right' : 'ph-minus';

  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3 }}>
      <span>{formatValue(current)}</span>
      <span
        title="So với tuần/tháng liền trước"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
          color,
          fontSize: 11,
          whiteSpace: 'nowrap',
        }}
      >
        <i className={`ph-bold ${icon}`} />
        {direction === 'down' ? '-' : direction === 'up' ? '+' : ''}
        {percent}
      </span>
    </span>
  );
}

function DetailSection({ title, rows, showCost = true, costKey = 'cost', costLabel = 'Chi phí' }) {
  return (
    <div className="card" style={{ padding: 0 }}>
      <h4 style={{ padding: '18px 20px 0' }}>{title}</h4>
      <DataTable
        columns={[
          { key: 'exit_date', label: 'Ngày ra xưởng', render: (r) => fmtDate(r.exit_date) },
          { key: 'plate_number', label: 'Biển số' },
          { key: 'work_type', label: 'Loại công việc', render: (r) => r.work_type || '-' },
          { key: 'detail', label: 'Chi tiết', render: (r) => r.detail || '-' },
          { key: 'note', label: 'Ghi chú', render: (r) => r.note || '-' },
          { key: 'garage', label: 'Gara', render: (r) => r.garage || '-' },
          ...(showCost
            ? [{ key: costKey, label: costLabel, align: 'right', render: (r) => fmtInt(r[costKey]) + ' đ' }]
            : []),
        ]}
        rows={rows}
        emptyMessage="Không có xe trong kỳ này"
      />
    </div>
  );
}

function MaintenanceRecordsTable({ rows }) {
  const deviation = (row) => {
    if (row.odo != null && row.odo_target != null) return row.odo - row.odo_target;
    return row.odo_overdue == null ? null : -row.odo_overdue;
  };

  return (
    <div className="card" style={{ padding: 0 }}>
      <h4 style={{ padding: '18px 20px 0' }}>Danh sách xe bảo dưỡng trong kỳ đang chọn</h4>
      <DataTable
        columns={[
          { key: 'plate_number', label: 'BKS' },
          { key: 'vehicle_info', label: 'Tải trọng/Hãng', render: (row) => row.vehicle_info || '-' },
          { key: 'manufacture_year', label: 'Năm sử dụng', render: (row) => row.manufacture_year || '-' },
          { key: 'odo', label: 'ODO', align: 'right', render: (row) => fmtInt(row.odo) },
          { key: 'odo_target', label: 'KM định mức', align: 'right', render: (row) => fmtInt(row.odo_target) },
          { key: 'managing_department', label: 'Bộ phận QL', render: (row) => row.managing_department || '-' },
          {
            key: 'odo_overdue',
            label: 'Lệch mốc BD',
            align: 'right',
            render: (row) => {
              const value = deviation(row);
              if (value == null) return '-';
              if (value > 0) return <span style={{ color: '#e5484d' }}>{fmtInt(value)} km trễ</span>;
              if (value < 0) return <span style={{ color: '#16a34a' }}>{fmtInt(Math.abs(value))} km sớm</span>;
              return 'Đúng mốc';
            },
          },
          { key: 'compliance_check', label: 'Check', render: (row) => row.compliance_check || '-' },
        ]}
        rows={rows}
        emptyMessage="Không có xe bảo dưỡng trong kỳ này"
      />
    </div>
  );
}

export default function Reports() {
  const [period, setPeriod] = useState('week');
  const [selected, setSelected] = useState('');
  const [reportData, setReportData] = useState(null);
  const [error, setError] = useState('');
  const [maintenanceSchedule, setMaintenanceSchedule] = useState(null);
  const [maintenanceScheduleError, setMaintenanceScheduleError] = useState('');
  const [vehicles, setVehicles] = useState(null);
  const [vehiclesError, setVehiclesError] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('');
  const [weeklySnapshots, setWeeklySnapshots] = useState([]);
  const [monthlySnapshots, setMonthlySnapshots] = useState([]);
  const [snapshotError, setSnapshotError] = useState('');
  const [snapshotAction, setSnapshotAction] = useState('');
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [snapshotRefresh, setSnapshotRefresh] = useState(0);
  const [endDate, setEndDate] = useState(() => dateInputValue(new Date()));
  const [startDate, setStartDate] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() - 6);
    return dateInputValue(date);
  });

  const dataVersion = useDataVersion();
  const { hasRole } = useAuth();
  const weeklyPeriodOptions = useMemo(
    () => [...new Set([...(reportData?.periods || []), ...weeklySnapshots.map((snapshot) => snapshot.week_label)])].sort(),
    [reportData?.periods, weeklySnapshots],
  );
  const monthlyPeriodOptions = useMemo(
    () => [...new Set([...(reportData?.periods || []), ...monthlySnapshots.map((snapshot) => snapshot.month_label)])].sort(),
    [reportData?.periods, monthlySnapshots],
  );
  const lastReportQueryKey = useRef('');
  useEffect(() => {
    setSelectedCategory('');
  }, [period, selected, startDate, endDate]);

  useEffect(() => {
    let active = true;
    setMaintenanceScheduleError('');
    fetchMaintenanceSchedule()
      .then((rows) => {
        if (active) setMaintenanceSchedule(rows);
      })
      .catch((e) => {
        if (active) setMaintenanceScheduleError(e.message);
      });
    return () => {
      active = false;
    };
  }, [dataVersion]);

  useEffect(() => {
    let active = true;
    setVehiclesError('');
    fetchVehicles()
      .then((rows) => {
        if (active) setVehicles(rows);
      })
      .catch((e) => {
        if (active) setVehiclesError(e.message);
      });
    return () => {
      active = false;
    };
  }, [dataVersion]);

  useEffect(() => {
    let active = true;
    setSnapshotError('');
    Promise.all([fetchWeeklySnapshots(), fetchMonthlySnapshots()])
      .then(([weeklyData, monthlyData]) => {
        if (active) {
          setWeeklySnapshots(weeklyData?.snapshots || []);
          setMonthlySnapshots(monthlyData?.snapshots || []);
        }
      })
      .catch((e) => {
        if (active) setSnapshotError(e.message);
      });
    return () => {
      active = false;
    };
  }, [dataVersion, snapshotRefresh]);

  const queryStartDate = period === 'range' ? startDate : '';
  const queryEndDate = period === 'range' ? endDate : '';
  const rangeError =
    period === 'range' && (!startDate || !endDate || startDate > endDate)
      ? 'Vui lòng chọn ngày bắt đầu và ngày kết thúc hợp lệ.'
      : '';

  useEffect(() => {
    let active = true;
    setError('');
    if (rangeError) {
      setReportData(null);
      return () => {
        active = false;
      };
    }
    const queryKey = `${period}:${queryStartDate}:${queryEndDate}`;
    if (lastReportQueryKey.current !== queryKey) {
      lastReportQueryKey.current = queryKey;
      setReportData(null);
      setSelectedCategory('');
    }
    fetchReports(period, queryStartDate, queryEndDate)
      .then((data) => {
        if (!active) return;
        setReportData(data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [period, queryStartDate, queryEndDate, dataVersion, rangeError]);

  useEffect(() => {
    if (!reportData || period === 'range') return;
    const periods =
      period === 'week'
        ? weeklyPeriodOptions
        : period === 'month'
          ? monthlyPeriodOptions
          : reportData.periods;
    setSelected((current) => (periods.includes(current) ? current : periods[periods.length - 1] || ''));
  }, [period, reportData, weeklyPeriodOptions, monthlyPeriodOptions]);

  useEffect(() => {
    const handleExportPdf = () => exportPdf();
    window.addEventListener('fleet:export-report-pdf', handleExportPdf);
    return () => window.removeEventListener('fleet:export-report-pdf', handleExportPdf);
  }, [period, selected, startDate, endDate]);

  if (!reportData && !error && !rangeError) return <Loading />;

  const rangeSummary = period === 'range' && reportData ? summarizeRange(reportData) : null;
  const selectedSummary =
    period === 'range'
      ? rangeSummary?.summary
      : reportData?.rows.find((row) => row.label === selected);
  const selectedDetails =
    period === 'range'
      ? rangeSummary?.details || { categories: [], category_records: {}, maintenance_records: [], roadside_records: [], leak_records: [] }
      : reportData?.details[selected] || { categories: [], category_records: {}, maintenance_records: [], roadside_records: [], leak_records: [] };
  const compareRows = comparisonWindow(reportData, period, selected);
  const overdueVehicles = (maintenanceSchedule || []).filter(
    (row) => row.schedule_status === 'overdue' && row.remaining_odo != null && row.remaining_odo < 0,
  );
  const trendRows = period === 'range' ? (reportData?.rows || []).slice(-4) : compareRows;
  const chartSource = period === 'range' ? (reportData?.rows || []).slice(-12) : compareRows;
  const chartRows = chartSource.map((row) => ({
    label:
      period === 'range' ? fmtDate(row.label) : formatPeriodLabel(row.label, period),
    value: row.total_cost,
  }));
  const periodLabel =
    period === 'range'
      ? `${fmtDate(startDate)} - ${fmtDate(endDate)}`
    : formatPeriodLabel(selected, period);
  const categoryCostSeries = [
    { key: 'Bảo dưỡng', label: 'Bảo dưỡng', color: '#3b82f6' },
    { key: 'Sửa chữa', label: 'Sửa chữa', color: '#e5484d' },
    { key: 'Acquy', label: 'Ắc quy', color: '#f59e0b' },
    { key: 'Thay lốp', label: 'Thay lốp', color: '#8a5cf6' },
    { key: 'Khác', label: 'Khác', color: '#9aa1ab' },
    { key: 'Sự cố sửa chữa dọc đường', label: 'Sự cố dọc đường', color: '#ea580c' },
    { key: 'Kiểm tra - Sửa chữa chống dột', label: 'Chống dột', color: '#16a34a' },
  ];
  const countSeries = [
    { key: 'Bảo dưỡng', label: 'Bảo dưỡng', color: '#3b82f6' },
    { key: 'Sửa chữa', label: 'Sửa chữa', color: '#e5484d' },
    { key: 'Acquy', label: 'Ắc quy', color: '#f59e0b' },
    { key: 'Thay lốp', label: 'Thay lốp', color: '#8a5cf6' },
    { key: 'Sự cố sửa chữa dọc đường', label: 'Sự cố dọc đường', color: '#ea580c' },
    { key: 'Kiểm tra - Sửa chữa chống dột', label: 'Chống dột', color: '#16a34a' },
    { key: 'Khác', label: 'Khác', color: '#9aa1ab' },
  ];
  const garageTotals = new Map();
  trendRows.forEach((row) => {
    Object.entries(row.garage_costs || {}).forEach(([name, value]) => {
      garageTotals.set(name, (garageTotals.get(name) || 0) + value);
    });
  });
  const sortedGarages = [...garageTotals.entries()].sort((a, b) => b[1] - a[1]);
  const topGarageNames = sortedGarages.slice(0, 5).map(([name]) => name);
  const otherGarageNames = sortedGarages.slice(5).map(([name]) => name);
  const garageSeries = [
    ...topGarageNames.map((name, index) => ({
      key: name,
      label: name,
      color: ['#3b82f6', '#e5484d', '#f59e0b', '#8a5cf6', '#16a34a'][index % 5],
    })),
    ...(otherGarageNames.length
      ? [{ key: 'other-garages', label: 'Các gara khác', color: '#9aa1ab' }]
      : []),
  ];
  const chartPeriodLabel = (label) =>
    period === 'range' ? fmtDate(label) : formatPeriodLabel(label, period);
  const categoryChartData = trendRows.map((row) => ({
    label: chartPeriodLabel(row.label),
    parts: categoryCostSeries.map((series) => row.category_costs?.[series.key] || 0),
  }));
  const garageChartData = trendRows.map((row) => ({
    label: chartPeriodLabel(row.label),
    parts: [
      ...topGarageNames.map((name) => row.garage_costs?.[name] || 0),
      ...(otherGarageNames.length
        ? [otherGarageNames.reduce((sum, name) => sum + (row.garage_costs?.[name] || 0), 0)]
        : []),
    ],
  }));
  const garageRows = Object.entries(selectedSummary?.garage_costs || {})
    .map(([garage, total_cost]) => ({
      garage,
      count: selectedSummary.garage_counts?.[garage] || 0,
      total_cost,
    }))
    .sort((a, b) => b.total_cost - a.total_cost);
  const supplierNames = [
    ...new Set(
      compareRows.flatMap((row) =>
        Object.entries(row.garage_costs || {})
          .filter(([, cost]) => cost > 0)
          .map(([name]) => name),
      ),
    ),
  ].sort((a, b) => a.localeCompare(b, 'vi'));
  const categoryComparisonColumns = [
    {
      key: 'label',
      label: period === 'week' ? 'Tuần' : 'Tháng',
      render: (row) => formatPeriodLabel(row.label, period),
    },
    {
      key: 'total_cost',
      label: 'Tổng chi phí',
      align: 'right',
      render: (row) => (
        <TrendValue
          value={row.total_cost}
          previous={row.previous.total_cost}
          formatValue={(value) => `${fmtInt(value)} đ`}
        />
      ),
    },
    ...categoryCostSeries.map((series) => ({
      key: `category-${series.key}`,
      label: series.label,
      align: 'right',
      render: (row) => (
        <TrendValue
          value={row.category_costs?.[series.key] || 0}
          previous={row.previous.category_costs?.[series.key] || 0}
          formatValue={(value) => `${fmtInt(value)} đ`}
        />
      ),
    })),
  ];
  const supplierComparisonColumns = [
    {
      key: 'label',
      label: period === 'week' ? 'Tuần' : 'Tháng',
      render: (row) => formatPeriodLabel(row.label, period),
    },
    {
      key: 'total_cost',
      label: 'Tổng chi phí',
      align: 'right',
      render: (row) => (
        <TrendValue
          value={row.total_cost}
          previous={row.previous.total_cost}
          formatValue={(value) => `${fmtInt(value)} đ`}
        />
      ),
    },
    ...supplierNames.map((name) => ({
      key: `supplier-${name}`,
      label: name === 'Chưa phân loại' ? name : `Gara: ${name}`,
      align: 'right',
      render: (row) => (
        <TrendValue
          value={row.garage_costs?.[name] || 0}
          previous={row.previous.garage_costs?.[name] || 0}
          formatValue={(value) => `${fmtInt(value)} đ`}
        />
      ),
    })),
  ];
  const countComparisonColumns = [
    {
      key: 'label',
      label: period === 'week' ? 'Tuần' : 'Tháng',
      render: (row) => formatPeriodLabel(row.label, period),
    },
    {
      key: 'count',
      label: 'Tổng lượt',
      align: 'right',
      render: (row) => (
        <TrendValue value={row.count} previous={row.previous.count} formatValue={fmtInt} />
      ),
    },
    {
      key: 'vehicle_count',
      label: 'Số xe',
      align: 'right',
      render: (row) => (
        <TrendValue value={row.vehicle_count} previous={row.previous.vehicle_count} formatValue={fmtInt} />
      ),
    },
    ...countSeries.map((series) => ({
      key: `count-${series.key}`,
      label: series.label,
      align: 'right',
      render: (row) => (
        <TrendValue
          value={row.category_counts?.[series.key] || 0}
          previous={row.previous.category_counts?.[series.key] || 0}
          formatValue={fmtInt}
        />
      ),
    })),
  ];
  const costCategoryRows = selectedDetails.categories.filter(
    (category) => category.total_cost > 0,
  );
  const categoryRows = selectedDetails.categories.slice().sort((a, b) => b.total_cost - a.total_cost);
  const selectedCategoryRecords = selectedCategory
    ? selectedDetails.category_records?.[selectedCategory] || []
    : [];
  const costPerVehicleRows = (period === 'range' ? [selectedSummary].filter(Boolean) : compareRows).map((row) => {
    const details = period === 'range' ? selectedDetails : reportData?.details[row.label];
    const maintenanceCost = row.category_costs?.['Bảo dưỡng'] || 0;
    const repairCost = row.category_costs?.['Sửa chữa'] || 0;
    const maintenanceVehicles = countCategoryVehicles(details, 'Bảo dưỡng');
    const repairVehicles = countCategoryVehicles(details, 'Sửa chữa');
    return {
      label: period === 'range' ? periodLabel : formatPeriodLabel(row.label, period),
      maintenanceCost,
      maintenanceVehicles,
      maintenancePerVehicle: maintenanceVehicles ? Math.round(maintenanceCost / maintenanceVehicles) : null,
      repairCost,
      repairVehicles,
      repairPerVehicle: repairVehicles ? Math.round(repairCost / repairVehicles) : null,
    };
  });
  const uniqueVehicles = [
    ...new Map((vehicles || []).filter((vehicle) => vehicle.plate_number).map((vehicle) => [vehicle.plate_number, vehicle])).values(),
  ];
  const selectedSnapshot =
    period === 'week'
      ? weeklySnapshots.find((snapshot) => snapshot.week_label === selected)
      : period === 'month'
        ? monthlySnapshots.find((snapshot) => snapshot.month_label === selected)
        : null;
  const vehicleCount = selectedSnapshot?.fleet_size ?? uniqueVehicles.length;
  const vehicleStatusCounts = new Map(selectedSnapshot ? Object.entries(selectedSnapshot.status_counts || {}) : []);
  if (!selectedSnapshot) {
    uniqueVehicles.forEach((vehicle) => {
      const status = vehicle.status || 'Không rõ';
      vehicleStatusCounts.set(status, (vehicleStatusCounts.get(status) || 0) + 1);
    });
  }
  const statusSegments = [...vehicleStatusCounts.entries()]
    .sort(([statusA, countA], [statusB, countB]) =>
      Number(statusB === 'Hoạt động') - Number(statusA === 'Hoạt động') || countB - countA,
    )
    .map(([status, value]) => {
      const meta = vehicleStatusMeta(status);
      return { label: meta.label, value, color: meta.color };
    });
  const activeVehicleCount = selectedSnapshot
    ? Number(selectedSnapshot.status_counts?.['Hoạt động'] || 0)
    : uniqueVehicles.filter((vehicle) => vehicle.status === 'Hoạt động').length;
  const inactiveVehicles = selectedSnapshot
    ? selectedSnapshot.inactive_vehicles?.length
      ? selectedSnapshot.inactive_vehicles
      : (selectedSnapshot.inactive_plates || []).map((plate_number) => ({ plate_number, status: 'Không hoạt động' }))
    : uniqueVehicles
        .filter((vehicle) => vehicle.status !== 'Hoạt động')
        .sort((a, b) => String(a.status || '').localeCompare(String(b.status || ''), 'vi') || a.plate_number.localeCompare(b.plate_number, 'vi'));
  const fleetBreakdowns = {
    brand: selectedSnapshot ? selectedSnapshot.fleet_breakdown?.brand || [] : summarizeVehicles(uniqueVehicles, 'brand'),
    manager_unit: selectedSnapshot ? selectedSnapshot.fleet_breakdown?.manager_unit || [] : summarizeVehicles(uniqueVehicles, 'manager_unit'),
    fleet_team: selectedSnapshot ? selectedSnapshot.fleet_breakdown?.fleet_team || [] : summarizeVehicles(uniqueVehicles, 'fleet_team'),
  };

  async function runSnapshotBackfill() {
    setSnapshotBusy(true);
    setSnapshotAction('');
    try {
      const result =
        period === 'month'
          ? await rerunMonthlySnapshot()
          : await rerunWeeklySnapshot();
      if (period === 'month') {
        setMonthlySnapshots(result?.snapshots || []);
      } else {
        setWeeklySnapshots(result?.snapshots || []);
      }
      setSnapshotRefresh((version) => version + 1);
      setSnapshotAction(
        period === 'month'
          ? result?.created_month
            ? `Đã chốt bù cho tháng ${result.created_month}.`
            : `Tháng ${result?.target_month || 'gần nhất'} đã có số chốt, không bị ghi đè.`
          : result?.created_week
            ? `Đã chốt bù cho tuần ${result.created_week}.`
            : `Tuần ${result?.target_week || 'gần nhất'} đã có số chốt, không bị ghi đè.`,
      );
      setSnapshotError('');
    } catch (e) {
      setSnapshotError(e.message);
    } finally {
      setSnapshotBusy(false);
    }
  }

  async function exportPdf() {
    const element = document.getElementById('report-dashboard');
    if (!element) {
      window.alert('Chưa tải xong dashboard báo cáo.');
      return;
    }
    try {
      const canvas = await html2canvas(element, {
        scale: 2,
        useCORS: true,
        backgroundColor: '#ffffff',
        scrollX: 0,
        scrollY: 0,
      });
      const pdf = new jsPDF('p', 'mm', 'a4');
      const pageWidth = 210;
      const pageHeight = 297;
      const imageWidth = pageWidth;
      const imageHeight = (canvas.height * imageWidth) / canvas.width;
      let heightLeft = imageHeight;
      let position = 0;
      const image = canvas.toDataURL('image/png');

      pdf.addImage(image, 'PNG', 0, position, imageWidth, imageHeight);
      heightLeft -= pageHeight;
      while (heightLeft > 0) {
        position = heightLeft - imageHeight;
        pdf.addPage();
        pdf.addImage(image, 'PNG', 0, position, imageWidth, imageHeight);
        heightLeft -= pageHeight;
      }

      const fileLabel = String(periodLabel || 'dashboard').replace(/[<>:"/\\|?*]/g, '-');
      pdf.save(`Bao-cao-FLEET-OPS-${fileLabel}.pdf`);
    } catch (error) {
      window.alert(`Không xuất được PDF: ${error.message}`);
    }
  }

  function exportCurrentReport() {
    const fleetBreakdown = [
      ...fleetBreakdowns.brand.map((row) => ({ ...row, group: 'Hãng xe' })),
      ...fleetBreakdowns.manager_unit.map((row) => ({
        ...row,
        group: 'Bộ phận quản lý',
      })),
      ...fleetBreakdowns.fleet_team.map((row) => ({ ...row, group: 'Đội xe' })),
    ];
    const rows = [
      ...fleetBreakdown.map((row) => ({
        row_type: 'Quy mô đội xe',
        category: `${row.group}: ${row.label}`,
        count: row.count,
        percent: row.percent,
      })),
      {
        row_type: 'Tổng quan kỳ',
        category: 'Toàn kỳ',
        count: selectedSummary?.count,
        cost: selectedSummary?.total_cost,
      },
      ...categoryRows.map((category) => ({
        row_type: 'Tổng hợp hạng mục',
        category: category.label,
        count: category.count,
        cost: category.total_cost,
      })),
      ...categoryRows.flatMap((category) =>
        (selectedDetails.category_records?.[category.label] || []).map((record) => ({
          row_type: 'Chi tiết',
          category: category.label,
          count: 1,
          cost: record.category_cost,
          exit_date: record.exit_date ? fmtDate(record.exit_date) : '',
          plate_number: record.plate_number,
          work_type: record.work_type,
          detail: record.detail,
          note: record.note,
          garage: record.garage,
        })),
      ),
    ];
    const safePeriod = String(periodLabel || 'bao-cao').replace(/[<>:"/\\|?*]/g, '-');
    exportCsv(`bao-cao-${safePeriod}.csv`, rows, [
      { key: 'row_type', label: 'Loại dòng', value: (row) => row.row_type },
      { key: 'category', label: 'Hạng mục', value: (row) => row.category },
      { key: 'count', label: 'Số lượt', value: (row) => row.count },
      { key: 'cost', label: 'Chi phí phân bổ (đ)', value: (row) => row.cost },
      { key: 'percent', label: 'Tỷ trọng đội xe (%)', value: (row) => row.percent },
      { key: 'exit_date', label: 'Ngày ra xưởng', value: (row) => row.exit_date },
      { key: 'plate_number', label: 'Biển số', value: (row) => row.plate_number },
      { key: 'work_type', label: 'Loại công việc', value: (row) => row.work_type },
      { key: 'detail', label: 'Chi tiết', value: (row) => row.detail },
      { key: 'note', label: 'Ghi chú', value: (row) => row.note },
      { key: 'garage', label: 'Gara', value: (row) => row.garage },
    ]);
  }

  return (
    <div id="report-dashboard" className="report-page" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>Báo cáo</h1>
        <div className="seg">
          <label className={`seg-opt ${period === 'week' ? 'active' : ''}`}>
            <input type="radio" name="period" checked={period === 'week'} onChange={() => setPeriod('week')} />
            <span>Theo tuần</span>
          </label>
          <label className={`seg-opt ${period === 'month' ? 'active' : ''}`}>
            <input type="radio" name="period" checked={period === 'month'} onChange={() => setPeriod('month')} />
            <span>Theo tháng</span>
          </label>
          <label className={`seg-opt ${period === 'range' ? 'active' : ''}`}>
            <input type="radio" name="period" checked={period === 'range'} onChange={() => setPeriod('range')} />
            <span>Khoảng ngày</span>
          </label>
        </div>
        {period !== 'range' && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#6b7280', fontSize: 13 }}>
            {period === 'week' ? 'Tuần' : 'Tháng'}
            <select
              aria-label={period === 'week' ? 'Chọn tuần báo cáo' : 'Chọn tháng báo cáo'}
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              disabled={
                period === 'week'
                  ? !weeklyPeriodOptions.length
                  : period === 'month'
                    ? !monthlyPeriodOptions.length
                    : !reportData?.periods.length
              }
              style={{
                minWidth: 140,
                height: 38,
                padding: '0 10px',
                border: '1px solid #dfe3e8',
                borderRadius: 8,
                background: '#fff',
                color: '#273142',
                font: 'inherit',
              }}
            >
              {(period === 'week'
                ? weeklyPeriodOptions
                : period === 'month'
                  ? monthlyPeriodOptions
                  : reportData?.periods || []).length ? (
                (period === 'week'
                  ? weeklyPeriodOptions
                  : period === 'month'
                    ? monthlyPeriodOptions
                    : reportData?.periods || []).map((key) => (
                  <option key={key} value={key}>
                    {period === 'month' ? fmtMonthLabel(key) : key}
                  </option>
                ))
              ) : (
                <option value="">Chưa có dữ liệu</option>
              )}
            </select>
          </label>
        )}
      </div>

      {period === 'range' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <span style={{ color: '#6b7280', fontSize: 13 }}>Ngày xe ra xưởng:</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#6b7280', fontSize: 13 }}>
            Từ
            <input
              type="date"
              aria-label="Ngày bắt đầu báo cáo"
              value={startDate}
              max={endDate || undefined}
              onChange={(event) => setStartDate(event.target.value)}
              style={{
                height: 38,
                padding: '0 10px',
                border: '1px solid #dfe3e8',
                borderRadius: 8,
                background: '#fff',
                color: '#273142',
                font: 'inherit',
              }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#6b7280', fontSize: 13 }}>
            Đến
            <input
              type="date"
              aria-label="Ngày kết thúc báo cáo"
              value={endDate}
              min={startDate || undefined}
              onChange={(event) => setEndDate(event.target.value)}
              style={{
                height: 38,
                padding: '0 10px',
                border: '1px solid #dfe3e8',
                borderRadius: 8,
                background: '#fff',
                color: '#273142',
                font: 'inherit',
              }}
            />
          </label>
        </div>
      )}

      <div className="card report-actions" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '12px 14px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <strong style={{ fontSize: 13 }}>
            {period === 'month' ? 'Chốt số tháng' : 'Chốt số tuần'}
          </strong>
          <span style={{ color: '#8b929c', fontSize: 12 }}>
            {selectedSnapshot
              ? `Đã chốt ${period === 'month' ? selectedSnapshot.month_label : selectedSnapshot.week_label} lúc ${fmtDateTime(selectedSnapshot.frozen_at)}`
              : period === 'week'
                ? 'Tuần đang chọn chưa có số chốt.'
                : period === 'month'
                  ? 'Tháng đang chọn chưa có số chốt.'
                  : 'Chốt số chỉ áp dụng cho kỳ tuần hoặc tháng.'}
          </span>
          {snapshotAction && <span style={{ color: '#5b636f', fontSize: 12 }}>{snapshotAction}</span>}
          {IS_STATIC ? (
            <span style={{ color: '#8b929c', fontSize: 12 }}>
              Bản xem trước chỉ đọc; chức năng chốt số cần backend.
            </span>
          ) : (
            snapshotError && <span style={{ color: '#e5484d', fontSize: 12 }}>Lỗi chốt số: {snapshotError}</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {!IS_STATIC && hasRole('admin', 'manager') && (
            <button type="button" className="btn" onClick={runSnapshotBackfill} disabled={snapshotBusy}>
              <i className="ph-duotone ph-arrow-clockwise" />
              {snapshotBusy ? 'Đang chốt...' : 'Chạy lại chốt số'}
            </button>
          )}
        </div>
      </div>

      {error && <div style={{ color: '#e5484d' }}>Lỗi tải dữ liệu: {error}</div>}
      {rangeError && <div style={{ color: '#e5484d' }}>{rangeError}</div>}
      <div style={{ fontSize: 12, color: '#8b929c' }}>
        Báo cáo kỳ {periodLabel || '-'} · Chi phí và số lượt được xếp kỳ theo ngày xe ra xưởng (ngày hoàn thành sửa chữa).
        Tổng chi phí bao gồm toàn bộ chi phí có ghi trong Sheet, kể cả sự cố dọc đường và chống dột.
      </div>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 19, color: '#273142' }}>Quy mô đội xe</h2>
          <p style={{ margin: '5px 0 0', color: '#8b929c', fontSize: 13 }}>
            {selectedSnapshot
              ? `${fmtInt(vehicleCount)} xe duy nhất · Số đã chốt cho ${period === 'month' ? selectedSnapshot.month_label : selectedSnapshot.week_label}.`
              : vehiclesError
              ? `Lỗi tải danh sách xe: ${vehiclesError}`
              : vehicles
                ? `${fmtInt(vehicleCount)} xe duy nhất · Thống kê toàn đội, không thay đổi theo kỳ báo cáo.`
                : 'Đang tải danh sách xe...'}
          </p>
        </div>
        {(selectedSnapshot || (!vehiclesError && vehicles)) && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(270px, 1fr))', gap: 12 }}>
            <VehicleDistributionTable title="Theo hãng xe" rows={fleetBreakdowns.brand} />
            <VehicleDistributionTable title="Theo bộ phận quản lý" rows={fleetBreakdowns.manager_unit} />
            <VehicleDistributionTable title="Theo đội xe" rows={fleetBreakdowns.fleet_team} />
          </div>
        )}
      </section>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 19, color: '#273142' }}>Tổng quan báo cáo</h2>
              <p style={{ margin: '5px 0 0', color: '#8b929c', fontSize: 13 }}>
                Chi phí và số lượt công việc trong kỳ đang chọn.
              </p>
            </div>
            <button type="button" className="btn" onClick={exportCurrentReport} disabled={!selectedSummary}>
              <i className="ph-duotone ph-download-simple" />
              Xuất CSV (Excel)
            </button>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: 14 }}>
          <KpiCard
            label="Tổng chi phí trong kỳ"
            value={fmtInt(selectedSummary?.total_cost || 0)}
            unit="đ"
            icon="coins"
            iconBg="#dcfce7"
            iconColor="#16a34a"
          />
          <KpiCard label="Tổng lượt ghi nhận" value={fmtInt(selectedSummary?.count || 0)} icon="list" iconBg="#eef2ff" iconColor="#4f46e5" />
          <KpiCard label="Bảo dưỡng" value={fmtInt(selectedSummary?.maintenance_count || 0)} icon="wrench" iconBg="#dbeafe" iconColor="#2563eb" />
          <KpiCard label="Sửa chữa" value={fmtInt(selectedSummary?.repair_count || 0)} icon="toolbox" iconBg="#fee2e2" iconColor="#dc2626" />
          <KpiCard label="Ắc quy" value={fmtInt(selectedSummary?.battery_count || 0)} icon="battery-full" iconBg="#fef3c7" iconColor="#b98a00" />
          <KpiCard label="Thay lốp" value={fmtInt(selectedSummary?.tire_count || 0)} icon="circle" iconBg="#f3e8ff" iconColor="#8a5cf6" />
          <KpiCard label="Sự cố dọc đường" value={fmtInt(selectedSummary?.roadside_count || 0)} icon="warning" iconBg="#fff7ed" iconColor="#ea580c" />
          <KpiCard label="Chống dột" value={fmtInt(selectedSummary?.leak_repair_count || 0)} icon="drop" iconBg="#dcfce7" iconColor="#16a34a" />
          <KpiCard label="Khác" value={fmtInt(selectedSummary?.other_count || 0)} icon="wrench" iconBg="#f1f5f9" iconColor="#64748b" />
        </div>
      </section>

      <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 14, alignItems: 'stretch' }}>
        <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
          <h4>Trạng thái hoạt động xe</h4>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14 }}>
            <Donut
              segments={statusSegments}
              centerLabel={`${Math.round((activeVehicleCount / (vehicleCount || 1)) * 100)}%`}
              centerSub="hoạt động"
              size={190}
              thickness={30}
              labelSize={26}
              subSize={12}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7, width: '100%' }}>
              {statusSegments.map((segment) => (
                <div key={segment.label} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ width: 9, height: 9, flex: 'none', borderRadius: 3, background: segment.color }} />
                  <span style={{ fontSize: 12, flex: 1, color: '#5b636f', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{segment.label}</span>
                  <span style={{ font: '600 12.5px var(--font-heading)', whiteSpace: 'nowrap' }}>
                    {fmtInt(segment.value)} <span style={{ fontSize: 10.5, fontWeight: 400, color: '#9aa1ab' }}>({Math.round((segment.value / (vehicleCount || 1)) * 100)}%)</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="card" style={{ padding: 0, minWidth: 0 }}>
          <h4 style={{ padding: '18px 20px 0' }}>Danh sách xe không hoạt động và lý do</h4>
          <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
            Lý do hiển thị theo trạng thái được ghi nhận trong dữ liệu xe.
          </p>
          <DataTable
            columns={[
              { key: 'plate_number', label: 'Biển số' },
              { key: 'brand', label: 'Hãng xe', render: (vehicle) => vehicle.brand || '-' },
              { key: 'vehicle_model', label: 'Thông tin xe', render: (vehicle) => vehicle.vehicle_model || vehicle.load_capacity || '-' },
              { key: 'manager_unit', label: 'Bộ phận quản lý', render: (vehicle) => vehicle.manager_unit || '-' },
              { key: 'status', label: 'Lý do không hoạt động', render: (vehicle) => vehicle.status || 'Chưa ghi lý do' },
            ]}
            rows={inactiveVehicles}
            emptyMessage="Hiện không có xe không hoạt động"
          />
        </div>
      </section>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 19, color: '#273142' }}>I. Chi phí bảo dưỡng, sửa chữa</h2>
          <p style={{ margin: '5px 0 0', color: '#8b929c', fontSize: 13 }}>
            Chi phí theo hạng mục và gara, bao gồm cả sự cố dọc đường và chống dột.
          </p>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 14 }}>
          <div className="card">
            <h4>So sánh tổng chi phí · {period === 'week' ? '4 tuần' : period === 'month' ? '4 tháng' : 'theo ngày'}</h4>
            <Bars data={chartRows} color="#3b82f6" unit="đ" height={160} />
          </div>
          <div className="card">
            <h4>Chi phí theo hạng mục</h4>
            {period === 'range' ? (
              <Bars
                data={costCategoryRows.map((row) => ({ label: row.label, value: row.total_cost }))}
                color="#8a5cf6"
                unit="đ"
                height={160}
              />
            ) : (
              <GroupedBars
                data={categoryChartData}
                colors={categoryCostSeries.map((series) => series.color)}
                seriesLabels={categoryCostSeries.map((series) => series.label)}
                unit="đ"
                height={160}
              />
            )}
          </div>
          <div className="card">
            <h4>Chi phí theo gara{period === 'range' ? ' trong khoảng đã chọn' : ` · ${period === 'week' ? '4 tuần' : '4 tháng'} gần kỳ đang chọn`}</h4>
            {period === 'range' ? (
              <Bars
                data={garageRows.slice(0, 12).map((row) => ({ label: row.garage, value: row.total_cost }))}
                color="#16a34a"
                unit="đ"
                height={160}
              />
            ) : (
              <GroupedBars
                data={garageChartData}
                colors={garageSeries.map((series) => series.color)}
                seriesLabels={garageSeries.map((series) => series.label)}
                unit="đ"
                height={160}
              />
            )}
          </div>
        </div>
        <div className="card" style={{ padding: 0 }}>
          <h4 style={{ padding: '18px 20px 0' }}>Chi phí theo gara trong kỳ đang chọn</h4>
          <DataTable
            columns={[
              { key: 'garage', label: 'Gara' },
              { key: 'count', label: 'Số lượt', align: 'right', render: (row) => fmtInt(row.count) },
              { key: 'total_cost', label: 'Tổng chi phí', align: 'right', render: (row) => `${fmtInt(row.total_cost)} đ` },
            ]}
            rows={garageRows}
            emptyMessage="Không có chi phí ghi nhận trong kỳ này"
          />
        </div>
        {period !== 'range' && (
          <div className="card" style={{ padding: 0 }}>
            <h4 style={{ padding: '18px 20px 0' }}>So sánh tổng chi phí và các hạng mục</h4>
            <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
              Mũi tên và phần trăm thể hiện thay đổi so với tuần/tháng liền trước.
            </p>
            <DataTable columns={categoryComparisonColumns} rows={compareRows} emptyMessage="Chưa có dữ liệu so sánh" />
          </div>
        )}
        {period !== 'range' && (
          <div className="card" style={{ padding: 0 }}>
            <h4 style={{ padding: '18px 20px 0' }}>So sánh tổng chi phí và các nhà cung cấp</h4>
            <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
              Chỉ hiển thị nhà cung cấp có phát sinh chi phí trong ít nhất một trong 4 kỳ so sánh.
            </p>
            <DataTable columns={supplierComparisonColumns} rows={compareRows} emptyMessage="Chưa có dữ liệu so sánh" />
          </div>
        )}
        <div className="card" style={{ padding: 0 }}>
          <h4 style={{ padding: '18px 20px 0' }}>Chi phí bảo dưỡng và sửa chữa bình quân trên mỗi xe</h4>
          <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
            Mỗi mức bình quân = tổng chi phí hạng mục chia cho số xe duy nhất có phát sinh hạng mục đó trong kỳ.
          </p>
          <DataTable
            columns={[
              { key: 'label', label: period === 'range' ? 'Khoảng thời gian' : period === 'week' ? 'Tuần' : 'Tháng' },
              { key: 'maintenanceCost', label: 'Tổng chi phí bảo dưỡng', align: 'right', render: (row) => `${fmtInt(row.maintenanceCost)} đ` },
              { key: 'maintenanceVehicles', label: 'Số xe BD', align: 'right', render: (row) => fmtInt(row.maintenanceVehicles) },
              {
                key: 'maintenancePerVehicle',
                label: 'Bảo dưỡng/xe',
                align: 'right',
                render: (row) => row.maintenancePerVehicle == null ? '-' : `${fmtInt(row.maintenancePerVehicle)} đ`,
              },
              { key: 'repairCost', label: 'Tổng chi phí sửa chữa', align: 'right', render: (row) => `${fmtInt(row.repairCost)} đ` },
              { key: 'repairVehicles', label: 'Số xe SC', align: 'right', render: (row) => fmtInt(row.repairVehicles) },
              {
                key: 'repairPerVehicle',
                label: 'Sửa chữa/xe',
                align: 'right',
                render: (row) => row.repairPerVehicle == null ? '-' : `${fmtInt(row.repairPerVehicle)} đ`,
              },
            ]}
            rows={costPerVehicleRows}
            emptyMessage="Chưa có dữ liệu so sánh"
          />
        </div>
      </section>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 19, color: '#273142' }}>II. Thống kê số lượng công việc</h2>
          <p style={{ margin: '5px 0 0', color: '#8b929c', fontSize: 13 }}>
            Thống kê lượt theo loại công việc; sự cố dọc đường và chống dột vẫn được tính số lượt riêng.
          </p>
        </div>
        {period !== 'range' && (
          <div className="card" style={{ padding: 0 }}>
            <h4 style={{ padding: '18px 20px 0' }}>So sánh số lượt trong 4 kỳ gần nhất</h4>
            <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
              Mũi tên và phần trăm thể hiện thay đổi so với tuần/tháng liền trước.
            </p>
            <DataTable columns={countComparisonColumns} rows={compareRows} emptyMessage="Chưa có dữ liệu so sánh" />
          </div>
        )}
        <div className="card" style={{ padding: 0 }}>
          <h4 style={{ padding: '18px 20px 0' }}>Tổng hợp hạng mục trong kỳ đang chọn</h4>
          <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
            Chọn một hạng mục để xem danh sách xe và chi tiết cơ bản.
          </p>
          <DataTable
            columns={[
              { key: 'label', label: 'Hạng mục' },
              { key: 'count', label: 'Số lượt', align: 'right', render: (row) => fmtInt(row.count) },
              { key: 'total_cost', label: 'Tổng chi phí', align: 'right', render: (row) => `${fmtInt(row.total_cost)} đ` },
            ]}
            rows={categoryRows}
            onRowClick={(row) => setSelectedCategory((current) => (current === row.label ? '' : row.label))}
            emptyMessage="Không có dữ liệu trong kỳ này"
          />
        </div>
        {selectedCategory && (
          <DetailSection
            title={`Chi tiết hạng mục: ${selectedCategory}`}
            rows={selectedCategoryRecords}
            costKey="category_cost"
            costLabel="Chi phí phân bổ"
          />
        )}
        <MaintenanceRecordsTable rows={selectedDetails.maintenance_records} />
        <div className="card" style={{ padding: 0 }}>
          <h4 style={{ padding: '18px 20px 0' }}>Xe đang trễ bảo dưỡng</h4>
          <p style={{ padding: '0 20px', margin: 0, color: '#8b929c', fontSize: 12 }}>
            Danh sách theo ODO hiện tại; số km trễ được tính bằng ODO hiện tại trừ mốc bảo dưỡng.
          </p>
          {maintenanceScheduleError ? (
            <div style={{ padding: 20, color: '#e5484d' }}>
              Lỗi tải lịch bảo dưỡng: {maintenanceScheduleError}
            </div>
          ) : maintenanceSchedule ? (
            <DataTable
              columns={[
                { key: 'plate_number', label: 'BKS' },
                { key: 'brand', label: 'Hãng xe', render: (row) => row.brand || '-' },
                { key: 'manager_unit', label: 'Bộ phận QL', render: (row) => row.manager_unit || '-' },
                {
                  key: 'current_odo',
                  label: 'ODO hiện tại',
                  align: 'right',
                  render: (row) => (row.current_odo == null ? '-' : fmtInt(row.current_odo)),
                },
                {
                  key: 'next_maintenance_odo',
                  label: 'Mốc bảo dưỡng',
                  align: 'right',
                  render: (row) => (row.next_maintenance_odo == null ? '-' : fmtInt(row.next_maintenance_odo)),
                },
                {
                  key: 'late_km',
                  label: 'Km trễ so với mốc',
                  align: 'right',
                  render: (row) => (
                    <span style={{ color: '#e5484d', fontWeight: 600 }}>
                      {fmtInt(Math.abs(row.remaining_odo))} km
                    </span>
                  ),
                },
              ]}
              rows={overdueVehicles}
              emptyMessage="Hiện không có xe trễ bảo dưỡng"
            />
          ) : (
            <div style={{ padding: 20, color: '#9aa1ab' }}>Đang tải lịch bảo dưỡng...</div>
          )}
        </div>
        <DetailSection
          title="Sự cố sửa chữa dọc đường"
          rows={selectedDetails.roadside_records}
        />
        <DetailSection
          title="Kiểm tra - Sửa chữa chống dột"
          rows={selectedDetails.leak_records}
        />
      </section>
    </div>
  );
}
