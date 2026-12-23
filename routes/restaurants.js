import express from "express";
import db from "../db.js";
import auth from "../middlewares/auth.js";
import upload, { uploadToCloudinary } from "../middlewares/upload.js";
import { emitCatalogUpdate } from "../utils/catalogEvents.js";
import { ensureCategoriesI18nSchema, ensureProductsI18nSchema, ensureRestaurantI18nSchema } from "../utils/catalogI18n.js";

function extractLatLng(url) {
  if (!url) return null;

  const decodedUrl = decodeURIComponent(String(url));

  const match = url.match(/@([-0-9.]+),([-0-9.]+)/);
  if (match) {
    return {
      lat: parseFloat(match[1]),
      lng: parseFloat(match[2])
    };
  }

  const qMatch = decodedUrl.match(/[?&](?:q|query)=([-0-9.]+),\s*([-0-9.]+)/);
  if (qMatch) {
    return {
      lat: parseFloat(qMatch[1]),
      lng: parseFloat(qMatch[2])
    };
  }

  const llMatch = decodedUrl.match(/[?&]ll=([-0-9.]+),\s*([-0-9.]+)/);
  if (llMatch) {
    return {
      lat: parseFloat(llMatch[1]),
      lng: parseFloat(llMatch[2])
    };
  }

  const dataMatch = decodedUrl.match(/!3d([-0-9.]+)!4d([-0-9.]+)/);
  if (dataMatch) {
    return {
      lat: parseFloat(dataMatch[1]),
      lng: parseFloat(dataMatch[2])
    };
  }

  return null;
}

const AR_DAYS = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

function getYemenNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Aden" }));
}

function parseTimeMinutes(value) {
  if (!value || !String(value).includes(":")) return null;
  const [hours, minutes] = String(value).split(":").map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 60 + minutes;
}

function isScheduleClosed(row) {
  return Number(row?.closed) === 1;
}

function isOpenAtSchedule(row, date) {
  if (!row || isScheduleClosed(row)) return false;

  const openMinutes = parseTimeMinutes(row.start_time);
  const closeMinutesRaw = parseTimeMinutes(row.end_time);
  if (openMinutes === null || closeMinutesRaw === null) return false;
  if (openMinutes === closeMinutesRaw) return true;

  const currentMinutes = date.getHours() * 60 + date.getMinutes();
  if (closeMinutesRaw > openMinutes) {
    return currentMinutes >= openMinutes && currentMinutes <= closeMinutesRaw;
  }

  return currentMinutes >= openMinutes || currentMinutes <= closeMinutesRaw;
}

function applyRestaurantScheduleState(restaurant, schedule, date = getYemenNow()) {
  restaurant.schedule = schedule;

  if (!schedule.length) {
    restaurant.is_open = 1;
    restaurant.today_start_time = null;
    restaurant.today_end_time = null;
    return restaurant;
  }

  const todaySchedule = schedule.find((row) => row.day === AR_DAYS[date.getDay()]);

  if (!todaySchedule || !todaySchedule.start_time || !todaySchedule.end_time) {
    restaurant.is_open = 1;
    restaurant.today_start_time = todaySchedule?.start_time || null;
    restaurant.today_end_time = todaySchedule?.end_time || null;
    return restaurant;
  }

  const isOpen =
    !isScheduleClosed(todaySchedule) &&
    (todaySchedule.start_time === todaySchedule.end_time ||
      isOpenAtSchedule(todaySchedule, date));

  restaurant.is_open = isOpen ? 1 : 0;
  restaurant.today_start_time = todaySchedule.start_time;
  restaurant.today_end_time = todaySchedule.end_time;
  return restaurant;
}

async function resolveMapUrl(url) {
  if (!url) return url;

  const trimmedUrl = String(url).trim();

  if (!/(maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(trimmedUrl)) {
    return trimmedUrl;
  }

  try {
    const response = await fetch(trimmedUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0"
      }
    });

    return response.url || trimmedUrl;
  } catch (err) {
    console.error("RESOLVE MAP URL ERROR:", err.message);
    return trimmedUrl;
  }
}

async function getLatLngFromMapUrl(url) {
  const directLocation = extractLatLng(url);
  if (directLocation) return directLocation;

  const resolvedUrl = await resolveMapUrl(url);
  return extractLatLng(resolvedUrl);
}

const router = express.Router();

/* ======================================================
   🟢 (APP) بحث المحلات والمنتجات
====================================================== */
router.get("/app/search", async (req, res) => {
  try {
    await ensureRestaurantI18nSchema();
    await ensureProductsI18nSchema();

    const q = String(req.query.q || "").trim();
    if (q.length < 1) {
      return res.json({ success: true, restaurants: [], products: [] });
    }

    const branch = req.headers["x-branch-id"] || null;
    const like = `%${q}%`;
    const branchSql = branch && branch !== "null" ? "AND r.branch_id = ?" : "";
    const branchParams = branch && branch !== "null" ? [branch] : [];

    const [restaurants] = await db.query(
      `
      SELECT
        r.id,
        r.name,
        r.name_en,
        r.address,
        r.address_en,
        r.image_url,
        r.branch_id,
        r.type_id,
        r.display_type,
        r.delivery_time
      FROM restaurants r
      WHERE (r.name LIKE ? OR IFNULL(r.name_en, '') LIKE ?)
      ${branchSql}
      ORDER BY r.sort_order ASC, r.id ASC
      LIMIT 30
      `,
      [like, like, ...branchParams]
    );

    const [products] = await db.query(
      `
      SELECT
        p.id,
        p.name,
        p.name_en,
        p.price,
        p.image_url,
        r.id AS restaurant_id,
        r.name AS restaurant_name,
        r.name_en AS restaurant_name_en,
        r.display_type,
        r.image_url AS restaurant_image
      FROM products p
      INNER JOIN restaurants r ON (
        EXISTS (
          SELECT 1
          FROM product_restaurants pr
          WHERE pr.product_id = p.id AND pr.restaurant_id = r.id
        )
        OR (
          NOT EXISTS (
            SELECT 1 FROM product_restaurants pr2 WHERE pr2.product_id = p.id
          )
          AND p.restaurant_id = r.id
        )
      )
      WHERE (p.name LIKE ? OR IFNULL(p.name_en, '') LIKE ?)
      ${branchSql}
      ORDER BY p.id DESC
      LIMIT 40
      `,
      [like, like, ...branchParams]
    );

    res.json({
      success: true,
      restaurants: restaurants || [],
      products: products || [],
    });
  } catch (err) {
    console.error("APP SEARCH ERROR:", err?.message || err);
    res.status(500).json({ success: false, restaurants: [], products: [] });
  }
});

/* ======================================================
   🟢 (APP) جلب فئات مطعم معيّن للتطبيق
====================================================== */
router.get("/app/:id/categories", async (req, res) => {
  try {
    await ensureCategoriesI18nSchema();
    const restaurantId = req.params.id;


    const [rows] = await db.query(
      `
      SELECT 
        c.id,
        c.name,
        c.name AS name_ar,
        c.name_en,
        c.image_url
      FROM categories c
      INNER JOIN restaurant_categories rc
        ON rc.category_id = c.id
      WHERE rc.restaurant_id = ?
      ORDER BY COALESCE(c.sort_order, 0) ASC, c.id ASC
      `,
      [restaurantId]
    );

    res.json({ success: true, categories: rows });
  } catch (err) {
    console.error("APP GET RESTAURANT CATEGORIES ERROR:", err?.message || err);
    res.status(500).json({ success: false, categories: [] });
  }
});

router.get("/app/:id/products", async (req, res) => {
  try {
    await ensureProductsI18nSchema();

    const restaurantId = req.params.id;

    const [rows] = await db.query(`
SELECT 

p.id,
p.name,
p.name AS name_ar,
p.name_en,
p.price,
p.notes,
p.notes AS notes_ar,
p.notes_en,
p.image_url,
? AS restaurant_id,
(p.is_parent + 0) AS is_parent,

/* الفئات */
(
  SELECT GROUP_CONCAT(category_id)
  FROM product_categories
  WHERE product_id = p.id
) AS category_ids,

/* نسبة الخصم */
IFNULL(ads.discount_percent,0) AS discount_percent,

/* السعر بعد الخصم */
ROUND(
  p.price - (p.price * IFNULL(ads.discount_percent,0) / 100)
) AS final_price

FROM products p

LEFT JOIN (
  SELECT restaurant_id, MAX(discount_percent) AS discount_percent
  FROM ads
  WHERE status='active'
  AND (start_date IS NULL OR start_date <= NOW())
  AND (end_date IS NULL OR end_date >= NOW())
  AND (
    branch_id IS NULL
    OR branch_id = (SELECT r.branch_id FROM restaurants r WHERE r.id = ads.restaurant_id LIMIT 1)
  )
  GROUP BY restaurant_id
) ads
ON ads.restaurant_id = ?

WHERE (
  EXISTS (
    SELECT 1 FROM product_restaurants pr
    WHERE pr.product_id = p.id AND pr.restaurant_id = ?
  )
  OR (
    NOT EXISTS (
      SELECT 1 FROM product_restaurants pr2 WHERE pr2.product_id = p.id
    )
    AND p.restaurant_id = ?
  )
)

ORDER BY p.id DESC
`, [restaurantId, restaurantId, restaurantId, restaurantId]);

    res.json({
      success: true,
      products: rows
    });

  } catch (err) {

    console.error("APP GET RESTAURANT PRODUCTS ERROR:", err?.message || err);

    res.status(500).json({
      success: false,
      products: []
    });

  }
});



/* ======================================================
   🟢 جلب كل المحلات للتطبيق (حسب الفرع)
====================================================== */
router.get("/app", async (req, res) => {
  try {
    await ensureRestaurantI18nSchema();

    const branch = req.headers["x-branch-id"] || null;

    const where = (branch && branch !== "null")
      ? "WHERE r.branch_id = ?"
      : "";
    const params = (branch && branch !== "null") ? [branch] : [];

    const [rows] = await db.query(
      `
      SELECT 
        r.id,
        r.name,
        r.name_en,
        r.address,
        r.address_en,
        r.image_url,
        r.sort_order,
        r.branch_id,
        r.type_id,
        r.display_type,
        r.delivery_time
      FROM restaurants r
      ${where}
      ORDER BY r.sort_order ASC
      `,
      params
    );

    const restaurantIds = rows.map((row) => row.id).filter(Boolean);
    const scheduleByRestaurant = new Map();

    if (restaurantIds.length) {
      const [schedules] = await db.query(
        `
        SELECT restaurant_id, day, start_time, end_time, closed
        FROM restaurant_schedule
        WHERE restaurant_id IN (?)
        `,
        [restaurantIds]
      );

      for (const item of schedules) {
        const list = scheduleByRestaurant.get(item.restaurant_id) || [];
        list.push({
          day: item.day,
          start_time: item.start_time,
          end_time: item.end_time,
          closed: item.closed,
        });
        scheduleByRestaurant.set(item.restaurant_id, list);
      }
    }

    const yemenNow = getYemenNow();

    for (const r of rows) {
      applyRestaurantScheduleState(r, scheduleByRestaurant.get(r.id) || [], yemenNow);
    }

    res.json({ success: true, restaurants: rows });
  } catch (err) {
    console.error("❌ خطأ في جلب المحلات للتطبيق:", err?.message || err);
    res.status(500).json({ success: false });
  }
});

/* ======================================================
   🟢 جلب مطاعم الفرع فقط (للتسويق)
====================================================== */

router.get("/list", async (req, res) => {
  try {

    const branchId = req.headers["x-branch-id"];

    if(!branchId){
      return res.json([]);
    }

    const [rows] = await db.query(`
      SELECT id, name
      FROM restaurants
      WHERE branch_id = ?
      ORDER BY name ASC
    `,[branchId]);

    res.json(rows);

  } catch (err) {

    console.error("LIST RESTAURANTS ERROR:", err?.message || err);
    res.status(500).json([]);

  }
});
/* =========================
   حماية كل المسارات
========================= */
router.use(auth);

/* ======================================================
   🟢 جلب جميع المطاعم مع الفئات + التوقيت + الترتيب
====================================================== */
router.get("/", async (req, res) => {
  try {
    await ensureRestaurantI18nSchema();
const { role, id, is_admin_branch, branch_id } = req.user;
const selectedBranch = req.headers["x-branch-id"];

let where = "";
let params = [];

if (role === "agent") {
  where = "WHERE r.agent_id = ?";
  params.push(id);
} else if (is_admin_branch) {
  if (selectedBranch && Number(selectedBranch) !== Number(branch_id)) {
    where = "WHERE r.branch_id = ?";
    params.push(selectedBranch);
  }
} else {
  where = "WHERE r.branch_id = ?";
  params.push(branch_id);
}

    const [rows] = await db.query(
      `
      SELECT 
        r.id,
        r.name,
        r.name_en,
        r.display_type,
        r.address,
        r.address_en,
        r.phone,
        r.image_url,
        r.map_url,
r.latitude,
r.longitude,
r.delivery_time,

        r.is_active,
        r.created_at,
        r.sort_order,
        r.type_id,
        r.branch_id,
        r.agent_id,
        b.name AS branch_name,
        a.name AS agent_name,

        COALESCE(GROUP_CONCAT(DISTINCT c.name SEPARATOR ', '), '') AS categories,
        COALESCE(GROUP_CONCAT(DISTINCT c.id SEPARATOR ','), '')    AS category_ids

      FROM restaurants r
      LEFT JOIN branches b ON b.id = r.branch_id
      LEFT JOIN agents a ON a.id = r.agent_id
      LEFT JOIN restaurant_categories rc 
        ON r.id = rc.restaurant_id
      LEFT JOIN categories c 
        ON rc.category_id = c.id

      ${where}
      GROUP BY r.id
      ORDER BY r.sort_order ASC
      `,
      params
    );

    for (const r of rows) {
      const [schedule] = await db.query(
        "SELECT day, start_time, end_time, closed FROM restaurant_schedule WHERE restaurant_id=?",
        [r.id]
      );
      r.schedule = schedule;
    }

    res.json({ success: true, restaurants: rows });
  } catch (err) {
    console.error("❌ خطأ في جلب المطاعم:", err?.message || err);
    res.status(500).json({ success: false });
  }
});

/* ======================================================
   ✅ إضافة مطعم جديد
====================================================== */
router.post("/", upload.single("image"), async (req, res) => {
  try {
    await ensureRestaurantI18nSchema();

    const {
      name,
      name_en = null,
      address = "",
      address_en = null,
      phone = "",
      map_url = null,
      category_ids = [],
      schedule = "[]",
      type_id = null,
       display_type = "product",
      agent_id = null,
      delivery_time = null,
      is_active = 1,
            image_url: bodyImageUrl,
    } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, message: "❌ اسم المطعم مطلوب" });
    }

    const { is_admin_branch, branch_id } = req.user;
    const selectedBranch = req.headers["x-branch-id"];

    let finalBranchId = branch_id;
    if (is_admin_branch && selectedBranch) {
      finalBranchId = selectedBranch;
    }

         let image_url = bodyImageUrl || null; // خذ الرابط من الفورم إن وجد

if (req.file?.buffer) {
  try {
    const result = await uploadToCloudinary(req.file.buffer, "restaurants");
    image_url = result.secure_url;
  } catch (cloudErr) {
    console.error("RESTAURANT IMAGE CLOUDINARY:", cloudErr?.message || cloudErr);
    // إن فشل Cloudinary نُبقي image_url من النموذج إن وُجد
  }
}


    const [[{ maxOrder }]] = await db.query(
      "SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM restaurants WHERE branch_id=?",
      [finalBranchId]
    );
const location = await getLatLngFromMapUrl(map_url);
const latitude = location?.lat || null;
const longitude = location?.lng || null;

const [result] = await db.query(
  `INSERT INTO restaurants
   (name, name_en, type_id, display_type, address, address_en, phone, image_url, map_url, latitude, longitude, delivery_time, is_active, sort_order, branch_id, agent_id, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
  [
    name,
    name_en || null,
    type_id || null,
    display_type,
    address,
    address_en || null,
    phone,
    image_url,
    map_url,
    latitude,
    longitude,
    delivery_time || null,
    is_active ? 1 : 0,
    maxOrder + 1,
    finalBranchId,
    agent_id || null,
  ]
);


    const restaurantId = result.insertId;

    // الفئات
    let cats = [];
    try {
      cats = typeof category_ids === "string" ? JSON.parse(category_ids) : category_ids;
    } catch {}

    for (const cid of cats) {
      await db.query(
        "INSERT INTO restaurant_categories (restaurant_id, category_id) VALUES (?, ?)",
        [restaurantId, cid]
      );
    }

    // التوقيت
    let sch = [];
    try {
      sch = JSON.parse(schedule);
    } catch {}

    for (const d of sch) {
      await db.query(
        `INSERT INTO restaurant_schedule
         (restaurant_id, day, start_time, end_time, closed)
         VALUES (?, ?, ?, ?, ?)`,
        [restaurantId, d.day, d.start || null, d.end || null, d.closed ? 1 : 0]
      );
    }

    res.json({ success: true, message: "✅ تم إضافة المطعم" });
    emitCatalogUpdate(req.app, { entity: "restaurants", action: "create" });
  } catch (err) {
    console.error("❌ خطأ في إضافة المطعم:", err?.message || err);
    res.status(500).json({ success: false, message: "❌ خطأ في السيرفر" });
  }
});

/* ======================================================
   ✏️ تعديل مطعم
====================================================== */
router.put("/:id", upload.single("image"), async (req, res) => {
  try {
    await ensureRestaurantI18nSchema();

    const {
      name,
      name_en,
      address,
      address_en,
      phone,
      map_url,
      category_ids,
      schedule,
      type_id = null,
       display_type, // 👈 استقبال القيمة هنا
      agent_id = null,
      delivery_time,
      is_active,
          image_url: bodyImageUrl,
    } = req.body;

    const updates = [];
    const params = [];

    if (name !== undefined) { updates.push("name=?"); params.push(name); }
    if (name_en !== undefined) { updates.push("name_en=?"); params.push(name_en || null); }
     if (display_type !== undefined) { updates.push("display_type=?"); params.push(display_type); } // 👈 تحديث القيمة
    if (address !== undefined) { updates.push("address=?"); params.push(address); }
    if (address_en !== undefined) { updates.push("address_en=?"); params.push(address_en || null); }
    if (phone !== undefined) { updates.push("phone=?"); params.push(phone); }
if (map_url !== undefined) {
  updates.push("map_url=?");
  params.push(map_url || null);

  const location = await getLatLngFromMapUrl(map_url);
  updates.push("latitude=?");
  params.push(location?.lat || null);

  updates.push("longitude=?");
  params.push(location?.lng || null);
}
    if (type_id !== undefined) { updates.push("type_id=?"); params.push(type_id || null); }

    if (agent_id !== undefined) {
      updates.push("agent_id=?");
      params.push(agent_id || null);
    }

    if (delivery_time !== undefined) {
      updates.push("delivery_time=?");
      params.push(delivery_time || null);
    }

 if (is_active !== undefined) {
  updates.push("is_active=?");
  params.push(Number(is_active));
}

  if (req.file?.buffer) {
      try {
        const result = await uploadToCloudinary(req.file.buffer, "restaurants");
        updates.push("image_url=?");
        params.push(result.secure_url);
      } catch (cloudErr) {
        console.error("RESTAURANT IMAGE CLOUDINARY:", cloudErr?.message || cloudErr);
        if (bodyImageUrl !== undefined) {
          updates.push("image_url=?");
          params.push(bodyImageUrl || null);
        }
      }
    } else if (bodyImageUrl !== undefined) {
      updates.push("image_url=?");
      params.push(bodyImageUrl || null);
    }

    if (updates.length) {
      params.push(req.params.id);
      await db.query(`UPDATE restaurants SET ${updates.join(", ")} WHERE id=?`, params);
    }

    // الفئات
    if (category_ids !== undefined) {
      await db.query("DELETE FROM restaurant_categories WHERE restaurant_id=?", [req.params.id]);

      let cats = [];
      try {
        cats = typeof category_ids === "string" ? JSON.parse(category_ids) : category_ids;
      } catch {}

      for (const cid of cats) {
        await db.query(
          "INSERT INTO restaurant_categories (restaurant_id, category_id) VALUES (?, ?)",
          [req.params.id, cid]
        );
      }
    }

    // التوقيت
    if (schedule !== undefined) {
      await db.query("DELETE FROM restaurant_schedule WHERE restaurant_id=?", [req.params.id]);

      let sch = [];
      try {
        sch = typeof schedule === "string" ? JSON.parse(schedule) : schedule;
      } catch {}

      for (const d of sch) {
        await db.query(
          `INSERT INTO restaurant_schedule
           (restaurant_id, day, start_time, end_time, closed)
           VALUES (?, ?, ?, ?, ?)`,
          [req.params.id, d.day, d.start || null, d.end || null, d.closed ? 1 : 0]
        );
      }
    }

    res.json({ success: true, message: "✅ تم تعديل المطعم" });
    emitCatalogUpdate(req.app, { entity: "restaurants", action: "update" });
  } catch (err) {
    console.error("❌ خطأ في تعديل المطعم:", err?.message || err);
    res.status(500).json({ success: false, message: "❌ خطأ في السيرفر" });
  }
});


/* ======================================================
   🔀 تحديث ترتيب المطاعم (حسب الفرع)
====================================================== */
router.post("/reorder", async (req, res) => {
  const conn = await db.getConnection();
  try {
    const { order } = req.body;
    const { branch_id, is_admin_branch } = req.user;

    await conn.beginTransaction();

    for (const item of order) {
      if (is_admin_branch) {
        // الأدمن العام يستطيع تعديل أي فرع
        await conn.query(
          "UPDATE restaurants SET sort_order=? WHERE id=?",
          [item.sort_order, item.id]
        );
      } else {
        // مستخدم الفرع يعدّل فقط مطاعمه
        await conn.query(
          "UPDATE restaurants SET sort_order=? WHERE id=? AND branch_id=?",
          [item.sort_order, item.id, branch_id]
        );
      }
    }

    await conn.commit();
    res.json({ success: true });
    emitCatalogUpdate(req.app, { entity: "restaurants", action: "reorder" });
  } catch (err) {
    await conn.rollback();
    console.error("❌ خطأ في إعادة الترتيب:", err?.message || err);
    res.status(500).json({ success: false });
  } finally {
    conn.release();
  }
});



/* ======================================================
   🗑️ حذف مطعم
====================================================== */
router.delete("/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM restaurant_categories WHERE restaurant_id=?", [req.params.id]);
    await db.query("DELETE FROM restaurant_schedule WHERE restaurant_id=?", [req.params.id]);
    await db.query("DELETE FROM restaurants WHERE id=?", [req.params.id]);

    res.json({ success: true, message: "🗑️ تم حذف المطعم" });
    emitCatalogUpdate(req.app, { entity: "restaurants", action: "delete" });
  } catch (err) {
    console.error("❌ خطأ في حذف المطعم:", err?.message || err);
    res.status(500).json({ success: false, message: "❌ خطأ في السيرفر" });
  }
});

/* ======================================================
   🟢 جلب فئات مطعم معيّن
====================================================== */
router.get("/:id/categories", async (req, res) => {
  try {
    const restaurantId = req.params.id;

    const [rows] = await db.query(
      `
      SELECT c.id, c.name
      FROM categories c
      INNER JOIN restaurant_categories rc
        ON rc.category_id = c.id
      WHERE rc.restaurant_id = ?
      ORDER BY c.id ASC
      `,
      [restaurantId]
    );

    res.json({ success: true, categories: rows });
  } catch (err) {
    console.error("❌ خطأ في جلب فئات المطعم:", err?.message || err);
    res.status(500).json({ success: false });
  }
});

/* ======================================================
   🟢 جلب منتجات مطعم معين
====================================================== */
router.get("/:id/products", async (req, res) => {
  try {
    const restaurantId = req.params.id;

    const [rows] = await db.query(
      `
SELECT 

p.id,
p.name,
p.price,
p.notes,
p.is_parent,
COUNT(DISTINCT pc2.child_id) AS children_count,

GROUP_CONCAT(pc.category_id) AS category_ids,

MAX(ads.discount_percent) AS discount_percent,

IFNULL(
  ROUND(p.price - (p.price * MAX(ads.discount_percent) / 100)),
  p.price
) AS final_price

FROM products p

LEFT JOIN product_categories pc
  ON pc.product_id = p.id

LEFT JOIN product_children pc2
  ON pc2.parent_id = p.id

LEFT JOIN ads
  ON ads.restaurant_id = ?
  AND ads.status='active'
  AND (ads.start_date IS NULL OR ads.start_date <= NOW())
  AND (ads.end_date IS NULL OR ads.end_date >= NOW())
  AND (
    ads.branch_id IS NULL
    OR ads.branch_id = (SELECT branch_id FROM restaurants WHERE id = ? LIMIT 1)
  )

WHERE (
  EXISTS (
    SELECT 1 FROM product_restaurants pr
    WHERE pr.product_id = p.id AND pr.restaurant_id = ?
  )
  OR (
    NOT EXISTS (
      SELECT 1 FROM product_restaurants pr2 WHERE pr2.product_id = p.id
    )
    AND p.restaurant_id = ?
  )
)

GROUP BY p.id
ORDER BY p.id DESC
      `,
      [restaurantId, restaurantId, restaurantId, restaurantId]
    );

    res.json({
      success: true,
      products: rows,
    });
  } catch (err) {
    console.error("GET RESTAURANT PRODUCTS ERROR:", err?.message || err);
    res.status(500).json({ success: false, products: [] });
  }
});




export default router;
