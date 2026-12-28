import json
import boto3
import time
import traceback
from urllib.parse import quote_plus
from decimal import Decimal

import google.auth.transport.requests
from google.oauth2 import id_token as google_id_token

# Initialize DynamoDB outside handler for connection reuse (reduces cold start)
dynamodb = boto3.resource('dynamodb', region_name='us-east-2')
products_table = dynamodb.Table('sneakers-for-less-products')
users_table = dynamodb.Table('sneakers-for-less-users')

API_VERSION = "8.0.0"  # Updated version with caching
CATEGORIES = ['Basketball', 'Running', 'Lifestyle', 'Soccer', 'Cricket', 'Luxury', 'Slides', 'Dress']
BRANDS = ['Jordan', 'Nike', 'Adidas', 'New Balance', 'Puma', 'Converse', 'Asics', 'Salomon', 'On', 'Hoka', 'Crocs', 'Common Projects', 'Golden Goose', 'Allen Edmonds', 'Cole Haan']

# ============================================
# IN-MEMORY CACHE (persists across warm Lambda invocations)
# ============================================
CACHE = {
    'products': None,
    'products_timestamp': 0,
    'deals': None,
    'deals_timestamp': 0
}
CACHE_TTL = 300  # 5 minutes cache

def get_cached_products():
    """Get products from cache or DynamoDB"""
    current_time = time.time()
    
    # Return cached if valid
    if CACHE['products'] and (current_time - CACHE['products_timestamp']) < CACHE_TTL:
        return CACHE['products']
    
    # Fetch from DynamoDB
    try:
        response = products_table.scan()
        products = response.get('Items', [])
        while 'LastEvaluatedKey' in response:
            response = products_table.scan(ExclusiveStartKey=response['LastEvaluatedKey'])
            products.extend(response.get('Items', []))
        
        # Convert Decimal to int/float for JSON serialization
        products = convert_decimals(products)
        
        # Update cache
        CACHE['products'] = products
        CACHE['products_timestamp'] = current_time
        
        return products
    except Exception as e:
        print(f"Error fetching products: {e}")
        return CACHE['products'] or []  # Return stale cache if available

def convert_decimals(obj):
    """Convert DynamoDB Decimal types to Python int/float"""
    if isinstance(obj, list):
        return [convert_decimals(i) for i in obj]
    elif isinstance(obj, dict):
        return {k: convert_decimals(v) for k, v in obj.items()}
    elif isinstance(obj, Decimal):
        if obj % 1 == 0:
            return int(obj)
        else:
            return float(obj)
    else:
        return obj

# ============================================
# STORE URLs
# ============================================
STORE_URLS = {
    'eBay': lambda q: f"https://www.ebay.com/sch/i.html?_nkw={quote_plus(q)}",
    'StockX': lambda q: f"https://stockx.com/search?s={quote_plus(q)}",
    'GOAT': lambda q: f"https://www.goat.com/search?query={quote_plus(q)}",
    'Flight Club': lambda q: f"https://www.flightclub.com/catalogsearch/result/?q={quote_plus(q)}",
    'Nike': lambda q: f"https://www.nike.com/w?q={quote_plus(q)}",
    'Foot Locker': lambda q: f"https://www.footlocker.com/search?query={quote_plus(q)}",
    'Adidas': lambda q: f"https://www.adidas.com/us/search?q={quote_plus(q)}",
    'New Balance': lambda q: f"https://www.newbalance.com/search/?q={quote_plus(q)}",
    'Amazon': lambda q: f"https://www.amazon.com/s?k={quote_plus(q)}",
    'Stadium Goods': lambda q: f"https://www.stadiumgoods.com/search?q={quote_plus(q)}",
}

def get_store_url(store_name, product_name):
    if store_name in STORE_URLS:
        return STORE_URLS[store_name](product_name)
    return f"https://www.google.com/search?q={quote_plus(store_name + ' ' + product_name)}"

# ============================================
# OPTIMIZED SEARCH (uses cached data)
# ============================================
def search_products(query):
    """Optimized search using cached products"""
    query_lower = query.lower()
    query_words = query_lower.split()
    products = get_cached_products()
    
    scored_results = []
    for product in products:
        name = product.get('name', '').lower()
        brand = product.get('brand', '').lower()
        category = product.get('category', '').lower()
        product_id = product.get('id', '').lower()
        sku = product.get('sku', '').lower()
        
        # Calculate relevance score
        score = 0
        
        # Exact ID match (highest priority)
        if query_lower == product_id:
            score += 1000
        
        # SKU match
        if query_lower == sku:
            score += 500
        
        # Full query in name
        if query_lower in name:
            score += 100
        
        # All words match
        all_words_match = all(word in name or word in brand for word in query_words)
        if all_words_match:
            score += 50
        
        # Individual word matches
        for word in query_words:
            if word in name:
                score += 10
            if word in brand:
                score += 5
            if word in category:
                score += 3
        
        if score > 0:
            scored_results.append((score, product))
    
    # Sort by score descending
    scored_results.sort(key=lambda x: x[0], reverse=True)
    return [p for _, p in scored_results]

def get_products_by_category(category):
    """Get products by category using cached data"""
    products = get_cached_products()
    return [p for p in products if p.get('category', '').lower() == category.lower()]

def get_products_by_brand(brand):
    """Get products by brand using cached data"""
    products = get_cached_products()
    return [p for p in products if p.get('brand', '').lower() == brand.lower()]

# ============================================
# DEALS SECTION (products with biggest discounts)
# ============================================
def get_deals(limit=20):
    """Get products with biggest discounts from retail"""
    current_time = time.time()
    
    # Return cached deals if valid
    if CACHE['deals'] and (current_time - CACHE['deals_timestamp']) < CACHE_TTL:
        return CACHE['deals'][:limit]
    
    products = get_cached_products()
    deals = []
    
    for product in products:
        retail = int(product.get('retail_price', 0))
        if retail <= 0:
            continue
            
        prices_str = product.get('prices', '[]')
        prices = json.loads(prices_str) if isinstance(prices_str, str) else prices_str
        
        if not prices:
            continue
            
        lowest = min(p.get('price', 999999) for p in prices)
        
        if lowest < retail:
            discount = retail - lowest
            discount_percent = round((discount / retail) * 100)
            
            deals.append({
                'id': product.get('id'),
                'name': product.get('name'),
                'brand': product.get('brand'),
                'category': product.get('category'),
                'image': product.get('image'),
                'retail_price': retail,
                'lowest_price': lowest,
                'discount': discount,
                'discount_percent': discount_percent,
                'condition': product.get('condition', 'new')
            })
    
    # Sort by discount percentage descending
    deals.sort(key=lambda x: x['discount_percent'], reverse=True)
    
    # Cache the deals
    CACHE['deals'] = deals
    CACHE['deals_timestamp'] = current_time
    
    return deals[:limit]

# ============================================
# PRODUCT FORMATTING
# ============================================
def format_product_response(product):
    prices_str = product.get('prices', '[]')
    prices = json.loads(prices_str) if isinstance(prices_str, str) else prices_str
    prices = sorted(prices, key=lambda x: x.get('price', 999999))
    
    product_name = product.get('name', '')
    for price in prices:
        price['url'] = get_store_url(price.get('store', ''), product_name)
    
    retail = int(product.get('retail_price', 0))
    lowest = prices[0]['price'] if prices else retail
    
    return {
        'id': product.get('id'),
        'name': product_name,
        'brand': product.get('brand'),
        'category': product.get('category'),
        'sku': product.get('sku'),
        'retail_price': retail,
        'image': product.get('image'),
        'colorway': product.get('colorway'),
        'condition': product.get('condition', 'new'),
        'lowest_price': lowest,
        'savings': max(0, retail - lowest),
        'discount_percent': round(((retail - lowest) / retail) * 100) if retail > 0 and lowest < retail else 0,
        'results': prices
    }

def format_product_list_item(product):
    prices_str = product.get('prices', '[]')
    prices = json.loads(prices_str) if isinstance(prices_str, str) else prices_str
    prices = sorted(prices, key=lambda x: x.get('price', 999999))
    
    retail = int(product.get('retail_price', 0))
    lowest = prices[0]['price'] if prices else retail
    
    return {
        'id': product.get('id'),
        'name': product.get('name'),
        'brand': product.get('brand'),
        'category': product.get('category'),
        'image': product.get('image'),
        'retail_price': retail,
        'lowest_price': lowest,
        'discount_percent': round(((retail - lowest) / retail) * 100) if retail > 0 and lowest < retail else 0,
        'condition': product.get('condition', 'new')
    }

# ============================================
# USER FUNCTIONS
# ============================================
def get_user_data(email):
    try:
        response = users_table.get_item(Key={'email': email.lower()})
        if 'Item' not in response:
            return None
        
        user = response['Item']
        favorites = user.get('favorites', '[]')
        alerts = user.get('priceAlerts', '[]')

        return {
            'favorites': json.loads(favorites) if isinstance(favorites, str) else favorites,
            'priceAlerts': json.loads(alerts) if isinstance(alerts, str) else alerts,
            'emailNotifications': bool(user.get('emailNotifications', True))
        }
    except Exception as e:
        print(f"Error getting user data: {e}")
        return None

def save_user_favorites(email, favorites):
    try:
        users_table.update_item(
            Key={'email': email.lower()},
            UpdateExpression='SET favorites = :f',
            ExpressionAttributeValues={':f': json.dumps(favorites)}
        )
        return True
    except Exception as e:
        print(f"Error saving favorites: {e}")
        return False

def save_user_alerts(email, alerts):
    try:
        users_table.update_item(
            Key={'email': email.lower()},
            UpdateExpression='SET priceAlerts = :a',
            ExpressionAttributeValues={':a': json.dumps(alerts)}
        )
        return True
    except Exception as e:
        print(f"Error saving alerts: {e}")
        return False

def save_user_settings(email, email_notifications):
    try:
        users_table.update_item(
            Key={'email': email.lower()},
            UpdateExpression='SET emailNotifications = :n',
            ExpressionAttributeValues={':n': bool(email_notifications)}
        )
        return True
    except Exception as e:
        print(f"Error saving settings: {e}")
        return False

# ============================================
# REQUEST BODY VALIDATION
# ============================================
MAX_LIST_ITEMS = 50
MAX_TEXT_LENGTH = 1000
MAX_PRICE = 1_000_000

class ValidationError(Exception):
    """The request body is invalid. The message is safe to show the client."""

def _text(value):
    return isinstance(value, str) and len(value) <= MAX_TEXT_LENGTH

def _price(value):
    # bool is an int subclass; the range check also rejects NaN and Infinity,
    # which json.loads accepts.
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= MAX_PRICE

# Field name -> check. Fields not listed here are dropped, not stored.
FAVORITE_FIELDS = {
    'id': _text, 'name': _text, 'brand': _text, 'image': _text,
    'lowest_price': _price, 'addedAt': _text,
}
ALERT_FIELDS = {
    'id': _text, 'name': _text, 'image': _text,
    'currentPrice': _price, 'targetPrice': _price, 'createdAt': _text,
    # Written by alert_checker.py and sent back by the frontend. Dropping them
    # would email the user again about a drop they already heard about.
    'lastNotifiedPrice': _price, 'notifiedAt': _text,
}

def parse_user_list(event, key, fields, required):
    """Return the validated list under `key` in the JSON body.

    Raises ValidationError unless it is a list of at most MAX_LIST_ITEMS objects
    that have every `required` field and only well-formed known fields.
    """
    body = event.get('body')
    try:
        data = json.loads(body) if isinstance(body, str) else body
    except ValueError:
        raise ValidationError('Body must be valid JSON')
    items = data.get(key) if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise ValidationError(f'{key} must be a list')
    if len(items) > MAX_LIST_ITEMS:
        raise ValidationError(f'{key} can have at most {MAX_LIST_ITEMS} items')

    cleaned = []
    for item in items:
        if not isinstance(item, dict):
            raise ValidationError(f'Each item in {key} must be an object')
        clean = {f: item[f] for f in fields if item.get(f) is not None}
        for field in required:
            if clean.get(field) in (None, ''):
                raise ValidationError(f'Each item in {key} needs a {field}')
        for field, value in clean.items():
            if not fields[field](value):
                raise ValidationError(f'Invalid {field} in {key}')
        cleaned.append(clean)
    return cleaned

# ============================================
# FIREBASE ID TOKEN VERIFICATION
# ============================================
FIREBASE_PROJECT_ID = "sneakers-for-less"

# Reuse a single transport across warm invocations (it caches the public certs).
_firebase_request = google.auth.transport.requests.Request()

def get_verified_email(event):
    """Verify the caller's Firebase ID token and return the verified email.

    Reads the `Authorization: Bearer <token>` header (either case). Verifies the token against Google's public
    certs with the Firebase project id as audience, using a path that needs no
    service-account private key. Returns the lowercased verified email on success,
    or None on ANY failure (missing header, expired/invalid token, wrong audience
    or issuer, or an email address the user has not proven they own).
    """
    request_headers = event.get('headers') or {}
    auth_header = request_headers.get('authorization') or request_headers.get('Authorization') or ''
    if not auth_header.startswith('Bearer '):
        return None
    token = auth_header[len('Bearer '):].strip()
    if not token:
        return None

    try:
        claims = google_id_token.verify_firebase_token(
            token,
            _firebase_request,
            audience=FIREBASE_PROJECT_ID
        )
    except Exception as e:
        print(f"Firebase token verification failed: {e}")
        return None

    if not claims:
        return None
    if claims.get('iss') != f"https://securetoken.google.com/{FIREBASE_PROJECT_ID}":
        return None
    # Anyone can sign up with someone else's address; only trust a verified one.
    if claims.get('email_verified') is not True:
        return None
    email = claims.get('email')
    if not email:
        return None
    return email.lower()

# ============================================
# MAIN HANDLER
# ============================================
ALLOWED_ORIGIN = 'https://www.sneakersforless.org'
# The only responses a browser or proxy may cache: public catalog data.
PRODUCT_ROUTES = {'/api/search', '/api/products', '/api/deals'}

def handler(event, context):
    path = event.get('rawPath') or event.get('path') or '/'
    http_method = event.get('requestContext', {}).get('http', {}).get('method') or event.get('httpMethod', 'GET')
    query_params = event.get('queryStringParameters') or {}
    
    headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        # Private unless the route is known to be the same for everyone, so
        # /api/user/* (and anything added later) is never cached by default.
        'Cache-Control': 'public, max-age=60' if path in PRODUCT_ROUTES else 'private, no-store'
    }
    
    if http_method == 'OPTIONS':
        return {'statusCode': 200, 'headers': headers, 'body': ''}
    
    try:
        # ============================================
        # ROOT - API Info
        # ============================================
        if path == '/' or path == '':
            all_products = get_cached_products()
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({
                    'service': 'Sneakers For Less API',
                    'version': API_VERSION,
                    'database': 'DynamoDB',
                    'caching': 'Enabled (5 min TTL)',
                    'total_products': len(all_products),
                    'categories': CATEGORIES,
                    'brands': BRANDS
                })
            }
        
        # ============================================
        # SEARCH
        # ============================================
        if path == '/api/search':
            query = query_params.get('q', '')
            if not query:
                return {'statusCode': 400, 'headers': headers, 'body': json.dumps({'error': 'Missing q parameter'})}
            
            results = search_products(query)
            if not results:
                return {'statusCode': 200, 'headers': headers, 'body': json.dumps({
                    'query': query,
                    'results': [],
                    'message': 'No products found'
                })}
            
            response = format_product_response(results[0])
            response['query'] = query
            response['total_matches'] = len(results)
            return {'statusCode': 200, 'headers': headers, 'body': json.dumps(response)}
        
        # ============================================
        # PRODUCTS LIST
        # ============================================
        if path == '/api/products':
            category = query_params.get('category')
            brand = query_params.get('brand')
            
            if category:
                products = get_products_by_category(category)
            elif brand:
                products = get_products_by_brand(brand)
            else:
                products = get_cached_products()
            
            # Sort by lowest price
            def get_lowest(p):
                pr = json.loads(p.get('prices', '[]')) if isinstance(p.get('prices'), str) else p.get('prices', [])
                return min((x.get('price', 999999) for x in pr), default=999999)
            
            products = sorted(products, key=get_lowest)
            formatted = [format_product_list_item(p) for p in products]
            
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({
                    'category': category,
                    'brand': brand,
                    'count': len(formatted),
                    'products': formatted
                })
            }
        
        # ============================================
        # DEALS - NEW ENDPOINT
        # ============================================
        if path == '/api/deals':
            try:
                limit = int(query_params.get('limit', 20))
            except ValueError:
                return {'statusCode': 400, 'headers': headers, 'body': json.dumps({'error': 'limit must be a whole number'})}
            limit = max(0, limit)  # a negative slice would return almost everything
            deals = get_deals(limit)
            
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({
                    'count': len(deals),
                    'deals': deals
                })
            }
        
        # ============================================
        # USER DATA
        # ============================================
        if path == '/api/user/data' and http_method == 'GET':
            email = get_verified_email(event)
            if not email:
                return {'statusCode': 401, 'headers': headers, 'body': json.dumps({'error': 'Unauthorized'})}

            data = get_user_data(email)
            if data:
                return {'statusCode': 200, 'headers': headers, 'body': json.dumps(data)}
            return {'statusCode': 404, 'headers': headers, 'body': json.dumps({'error': 'User not found'})}
        
        # ============================================
        # USER FAVORITES
        # ============================================
        if path == '/api/user/favorites' and http_method == 'POST':
            email = get_verified_email(event)
            if not email:
                return {'statusCode': 401, 'headers': headers, 'body': json.dumps({'error': 'Unauthorized'})}

            favorites = parse_user_list(event, 'favorites', FAVORITE_FIELDS, required=('id',))

            if save_user_favorites(email, favorites):
                return {'statusCode': 200, 'headers': headers, 'body': json.dumps({'success': True})}
            return {'statusCode': 500, 'headers': headers, 'body': json.dumps({'error': 'Failed to save'})}
        
        # ============================================
        # USER ALERTS
        # ============================================
        if path == '/api/user/alerts' and http_method == 'POST':
            email = get_verified_email(event)
            if not email:
                return {'statusCode': 401, 'headers': headers, 'body': json.dumps({'error': 'Unauthorized'})}

            alerts = parse_user_list(event, 'alerts', ALERT_FIELDS, required=('id', 'targetPrice'))
            if alerts:
                product_ids = {p.get('id') for p in get_cached_products()}
                if not product_ids:  # catalog unavailable: our fault, not the client's
                    raise RuntimeError('Cannot validate alerts: product catalog is empty')
                if any(a['id'] not in product_ids for a in alerts):
                    raise ValidationError('Unknown product id in alerts')

            if save_user_alerts(email, alerts):
                return {'statusCode': 200, 'headers': headers, 'body': json.dumps({'success': True})}
            return {'statusCode': 500, 'headers': headers, 'body': json.dumps({'error': 'Failed to save'})}

        # ============================================
        # USER SETTINGS
        # ============================================
        if path == '/api/user/settings' and http_method == 'POST':
            email = get_verified_email(event)
            if not email:
                return {'statusCode': 401, 'headers': headers, 'body': json.dumps({'error': 'Unauthorized'})}

            body = event.get('body', '{}')
            data = json.loads(body) if isinstance(body, str) else body
            email_notifications = bool(data.get('emailNotifications', True))

            if save_user_settings(email, email_notifications):
                return {'statusCode': 200, 'headers': headers, 'body': json.dumps({'success': True, 'emailNotifications': email_notifications})}
            return {'statusCode': 500, 'headers': headers, 'body': json.dumps({'error': 'Failed to save'})}

        # ============================================
        # CACHE STATS - Debug endpoint
        # ============================================
        if path == '/api/cache/stats':
            current_time = time.time()
            return {
                'statusCode': 200,
                'headers': headers,
                'body': json.dumps({
                    'products_cached': CACHE['products'] is not None,
                    'products_count': len(CACHE['products']) if CACHE['products'] else 0,
                    'products_age_seconds': round(current_time - CACHE['products_timestamp']) if CACHE['products'] else None,
                    'cache_ttl': CACHE_TTL,
                    'deals_cached': CACHE['deals'] is not None
                })
            }
        
        # ============================================
        # 404 Not Found
        # ============================================
        return {'statusCode': 404, 'headers': headers, 'body': json.dumps({'error': 'Not found'})}
        
    except ValidationError as e:
        return {'statusCode': 400, 'headers': headers, 'body': json.dumps({'error': str(e)})}
    except Exception as e:
        # Details go to CloudWatch only; the client gets a generic message.
        print(f"Error handling {http_method} {path}: {e}")
        traceback.print_exc()
        headers['Cache-Control'] = 'private, no-store'  # never cache a failure
        return {'statusCode': 500, 'headers': headers, 'body': json.dumps({'error': 'Internal error'})}