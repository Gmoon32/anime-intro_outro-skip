# Anime Skip Intro/Outro

![Logo Yozakura với hoa anh đào trong lòng trăng khuyết](public/icon48.png)

Tiện ích Chrome (Manifest V3) giúp bỏ qua đoạn mở đầu và kết thúc anime trên YouTube và các trang dùng trình phát video HTML5 tương thích. Giao diện Yozakura dùng tông kem, xanh mực và hồng phấn.

## Cài đặt từ mã nguồn

Chuẩn bị Chrome, Node.js 24 trở lên và pnpm.

```sh
pnpm install --frozen-lockfile
pnpm run build
```

1. Mở `chrome://extensions` và bật **Developer mode**.
2. Chọn **Load unpacked**, sau đó chọn thư mục `dist/` vừa tạo.
3. Tải lại trang video nếu trang đã mở trước khi cài tiện ích.

## Sử dụng

- Với **Auto-detect**, nút **Skip Intro** hoặc **Skip Outro** hiện khi video đi vào đoạn được nhận diện. Tiện ích dùng dữ liệu SponsorBlock trên YouTube và các tín hiệu có sẵn như chapter hoặc ảnh xem trước. Kết quả phụ thuộc vào dữ liệu của từng video.
- Nhấn **S** để bỏ qua hoặc **Z** để quay lại vị trí trước lần bỏ qua gần nhất.
- Tắt **Auto-detect** để dùng nút tua theo số giây đã cài. Mặc định là 85 giây, có thể chỉnh từ 5 đến 300 giây trong popup.
- Trong popup, bạn có thể bật hoặc tắt tiện ích, đổi phím bỏ qua và lưu cài đặt.

## Quyền truy cập

Tiện ích chạy trên các trang HTTP và HTTPS để tìm trình phát HTML5. Chrome lưu cấu hình qua `chrome.storage.sync`. Khi tra cứu SponsorBlock, tiện ích gửi ID video YouTube để lấy mốc intro và outro do cộng đồng đóng góp.

## Phát triển

```sh
pnpm run typecheck
pnpm test
pnpm exec playwright install chromium
pnpm run test:e2e
```

Kiểm thử E2E build lại `dist/` và nạp tiện ích vào Chromium. Dùng `pnpm run dev:chrome` để mở Chromium với tiện ích đã nạp.
