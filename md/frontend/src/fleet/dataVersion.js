import { createContext, useContext } from 'react';

// Tăng mỗi khi có bản dữ liệu mới (bản online đọc lại Google Sheet). Các trang/khung đưa giá trị
// này vào dependency của useEffect tải dữ liệu để TẢI LẠI NGẦM — giữ nguyên vị trí cuộn, tab,
// bộ lọc, ô tìm kiếm... thay vì dựng lại cả trang. Bản chạy server luôn là 0 (không đổi).
export const DataVersionContext = createContext(0);

export function useDataVersion() {
  return useContext(DataVersionContext);
}
