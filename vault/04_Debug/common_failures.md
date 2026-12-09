# Common Failures / Known Issues

## Chat evidence (2026-12-10)

- **ค้น `chat_index.json` ไม่เจออะไร** — `scripts/build_chat_index.js` ใส่ `tags` / `search_terms` เป็น `[]` ทุกครั้ง และ rebuild ทับ metadata ที่ review แล้ว ต้องมีที่มาจาก approved candidates ก่อน `searchChatChunks` จะใช้ได้จริง
- **ยังไม่มี rule bundle จริง** — `extract_candidates.js` ต้องได้ `--bundle` อย่างน้อย 1 ไฟล์ ตอนนี้มีแค่ fixture ใน test
- **ยังไม่มีขั้น apply review** — `review_decisions.schema.json` มีแล้ว แต่ยังไม่มี script เขียนผลลง dataset
- **`Extraction error: Run run_... already exists`** — input + bundle เดิม = `run_id` เดิม ใส่ `--force` ถ้าตั้งใจเขียนทับ
