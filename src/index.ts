export interface Env {
	DB: D1Database;
	R2: R2Bucket;
}

type Product = {
	id?: number;
	name: string;
	description: string;
	price: number;
	buy_link: string;
	images?: string[];
	created_at?: string;
	updated_at?: string;
};

const ALLOWED_ORIGIN = "*";

function corsHeaders() {
	return {
		"Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    	"Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    	"Access-Control-Allow-Headers": "Content-Type, Authorization",
	};
}

function json(data: unknown, init: ResponseInit = {}) {
	const headers = new Headers(init.headers || {});
	Object.entries(corsHeaders()).forEach(([k, v]) => headers.set(k, v as string));
	return new Response(JSON.stringify(data), { ...init, headers });
}

function text(msg: string, init: ResponseInit = {}) {
	const headers = new Headers(init.headers || {});
  	Object.entries(corsHeaders()).forEach(([k, v]) => headers.set(k, v as string));
  	return new Response(msg, { ...init, headers });
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (request.method === "OPTIONS") {
			return new Response(null, { headers: corsHeaders() });
		}

		try {
			//list products		
			if (request.method === "GET" && path === "/api/products") {
				const { results } = await env.DB
				.prepare("SELECT * FROM products")
				.all();
				return json(results);
			}

			//get one product
			const productMatch = path.match(/^\/api\/products\/(\d+)$/);
			if (request.method === "GET" && productMatch) {
				const id = Number(productMatch[1]);

				const product = await env.DB
				.prepare("SELECT * FROM products WHERE id = ?")
				.bind(id)
				.first();
				if (!product) return text("Product not found", { status: 404 });

				const images = await env.DB
				.prepare("SELECT image_url FROM product_images WHERE product_id = ?")
				.bind(id)
				.all();

				return json({ ...product, images: images.results.map(r => r.image_url) });
			}

			//create product
			if (request.method === "POST" && path === "/api/products") {
				const formData = await request.formData();

				const name = formData.get("name")?.toString();
				const price = Number(formData.get("price"));
				const buy_link = formData.get("buy_link")?.toString();
				const description = formData.get("description")?.toString();

				if (!name || price == null || !buy_link) {
					return text("name, price, and buy_link are required", { status: 400 });
				}

				const res = await env.DB
				.prepare(
					"INSERT INTO products (name, description, price, buy_link) VALUES (?, ?, ?, ?)"
				)
				.bind(name, description ?? null, price, buy_link)
				.run();

				const row = await env.DB
				.prepare("SELECT id FROM products WHERE rowid = last_insert_rowid()")
				.first();

				if(!row) return text("Failed to get product ID", { status: 500 });

				const productId = row.id;

				const files = formData.getAll("images") as File[];
				const imageUrls: string[] = [];

				for (const file of files) {
					const objectKey = `products/${productId}/${file.name}`
					await env.R2.put(objectKey, file.stream(), { httpMetadata: { contentType: file.type } });
        			imageUrls.push(`https://pub-df974554c2c34738a9a5162561da2394.r2.dev/${objectKey}`);

					await env.DB.prepare(
						"INSERT INTO product_images (product_id, image_url) VALUES (?, ?)"
        			).bind(productId, imageUrls[imageUrls.length - 1]).run();

				}
				
				    return json({ message: "Product created", images: imageUrls }, { status: 201 });
			}
			
			//update product
			if (request.method === "PUT" && productMatch) {
				const id = Number(productMatch[1]);
				const body = (await request.json()) as Product;

				const updates: string[] = [];
				const binds: unknown[] = [];

				if (body.name) { updates.push("name = ?"); binds.push(body.name); }
				if (body.description !== undefined) { updates.push("description = ?"); binds.push(body.description); }
				if (body.price !== undefined) { updates.push("price = ?"); binds.push(body.price); }
				if (body.buy_link) { updates.push("buy_link = ?"); binds.push(body.buy_link); }

				if (updates.length === 0) return text("No fields to update", { status: 400 });

				binds.push(id);

				const res = await env.DB
				.prepare(
					`UPDATE products SET ${updates.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
				)
				.bind(...binds)
				.run();

				if (!res.success) return text("Failed to update product", { status: 500 });
				return text("Product updated");
			}

			//delete product
			if (request.method === "DELETE" && productMatch) {
				const id = Number(productMatch[1]);
				const res = await env.DB
				.prepare("DELETE FROM products WHERE id = ?")
				.bind(id)
				.run();

				if (!res.success) return text("Failed to delete product", { status: 500 });
				return text("Product deleted");
			}

			//add images endpoint for existing products
			const addImagesMatch = path.match(/^\/api\/products\/(\d+)\/images$/);
			if (request.method === "POST" && addImagesMatch) {
				const id = Number(addImagesMatch[1]);
				const formData = await request.formData();
				const files = formData.getAll("images") as File[];

				if (!files.length) return text("No images provided", { status: 400 });

				const imageUrls: string[] = [];
				for (const file of files) {
					const objectKey = `products/${id}/${file.name}`;
					await env.R2.put(objectKey, file.stream(), { httpMetadata: { contentType: file.type } });
					const url = `https://pub-df974554c2c34738a9a5162561da2394.r2.dev/${objectKey}`;
					imageUrls.push(url);

					await env.DB.prepare("INSERT INTO product_images (product_id, image_url) VALUES (?, ?)").bind(id, url).run();
				}

				return json({ message: "Images added", images: imageUrls });
			}

			//delete images
			const deleteImageMatch = path.match(/^\/api\/products\/(\d+)\/images\/(.+)$/);
			if (request.method === "DELETE" && deleteImageMatch) {
				const productId = Number(deleteImageMatch[1]);
				const imageName = deleteImageMatch[2];
				const objectKey = `products/${productId}/${imageName}`;

				await env.R2.delete(objectKey);

				await env.DB.prepare("DELETE FROM product_images WHERE product_id = ? AND image_url LIKE ?")
					.bind(productId, `%/${imageName}`).run();

				return text("Image deleted");
			}
		
			return text("Not found :(", { status: 404 });
      } catch (err: any){
		return text(`Error: ${err?.message ?? "unknown"}`, { status: 500 });
	}
	}, 	
};
