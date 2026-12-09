# Common Failures / Known Issues

## Chat evidence (2026-12-10)

- **ค้น `chat_index.json` ไม่เจออะไร** — `scripts/build_chat_index.js` ใส่ `tags` / `search_terms` เป็น `[]` ทุกครั้ง และ rebuild ทับ metadata ที่ review แล้ว ต้องมีที่มาจาก approved candidates ก่อน `searchChatChunks` จะใช้ได้จริง
- **ยังไม่มี rule bundle จริง** — `extract_candidates.js` ต้องได้ `--bundle` อย่างน้อย 1 ไฟล์ ตอนนี้มีแค่ fixture ใน test
- **`Dataset ... already has a different record`** — `apply_review.js` ไม่เขียนทับ record id ซ้ำที่เนื้อหาต่าง แก้ใน dataset หรือ review เองแล้วรันใหม่
- **`Processed conversations file does not match the run input`** — normalize ใหม่หลัง extract แล้ว ต้อง extract ใหม่ให้ได้ run ใหม่
- **`accept` แล้ว schema fail** — rule `emit` ต้องเป็น record เต็มของ dataset (ไม่ต้องมี `status`) ไม่งั้นใช้ `edit` + `final_payload`
- **`Extraction error: Run run_... already exists`** — input + bundle เดิม = `run_id` เดิม ใส่ `--force` ถ้าตั้งใจเขียนทับ
