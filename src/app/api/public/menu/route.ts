import { NextResponse } from 'next/server'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}
export async function OPTIONS() {
  return new NextResponse(null, { headers: CORS })
}
import { serviceClient, orgBySlug } from '@/lib/public-site'

export async function GET(request: Request) {
  const slug = new URL(request.url).searchParams.get('slug') ?? ''
  if (!slug) return NextResponse.json({ error: 'slug required' }, { status: 400 })

  const org = await orgBySlug(slug)
  if (!org || !org.website_enabled) {
    return NextResponse.json({ error: 'Restaurant website not found or not enabled' }, { status: 404 })
  }

  const supabase = serviceClient()
  const [{ data: categories }, { data: items }] = await Promise.all([
    supabase.from('categories').select('id, name, display_order')
      .eq('organization_id', org.id).eq('is_active', true).order('display_order'),
    supabase.from('menu_items').select('id, name, description, price, image_url, category_id')
      .eq('organization_id', org.id).eq('is_available', true)
      .is('deleted_at', null).order('display_order'),
  ])

  return NextResponse.json({
    restaurant: {
      name: org.display_name || org.name,
      slug: org.slug,
      address: org.address,
      phone: org.phone,
      delivery_charge: Number(org.delivery_charge ?? 0),
    },
    categories: categories ?? [],
    items: items ?? [],
  }, { headers: CORS })
}
