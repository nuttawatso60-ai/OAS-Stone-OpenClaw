# Decisions

## 2026-05-11

เลือกใช้:
- Obsidian
- markdown memory
- OpenClaw

เหตุผล:
- local first
- cost ต่ำ
- ง่ายต่อ agent

## 2026-12-10 — Chat evidence: candidate extraction

เลือก:
- `scripts/extract_candidates.js` รัน rule bundle แบบ deterministic → candidate file + run manifest
- `source_ref` ใน candidate = `src_` + hash ของ path `.txt` (ไม่เผยชื่อไฟล์แชท)
- `candidate_id` ไม่รวม `run_id` → review เดิมใช้ต่อได้ถ้า evidence ไม่เปลี่ยน
- ignore `knowledge/datasets/drafts/` ใน Git เพราะมีข้อความแชท (de-identified แล้ว) และ captures

เหตุผล:
- ทำขั้น "extracted candidate" ใน Milestone 1 ให้ครบ ก่อนทำขั้น review
- ไม่ใช้ LLM/network → ผลซ้ำได้ ตรวจได้

## 2026-12-10 — Chat evidence: apply review

เลือก:
- `scripts/apply_review.js` อ่าน review decisions ของ 1 run → เขียน record ลง `knowledge/datasets/<dataset>.json`
- `accept` = ใช้ rule `emit` เป็น record, `edit` = ใช้ `final_payload`, captures ไม่เข้า dataset
- record ใหม่เป็น `draft` เสมอ owner เปลี่ยนเป็น `approved` เอง
- id ซ้ำแต่เนื้อหาต่าง = หยุด ไม่เขียนทับ
- เช็ค hash candidate file กับ manifest และ processed input กับ `input_sha256`

เหตุผล:
- human review กับ owner approval แยกกัน ตาม Milestone 1
- กันเขียนทับความรู้ที่ owner แก้ไว้
