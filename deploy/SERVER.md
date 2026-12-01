# Перенос Binotel на свой сервер (Ubuntu/Debian + Docker + nginx)

Нужно: сервер с root/sudo, поддомен, A-запись которого указывает на IP сервера (например `binotel.example.kz`).

## 1. Docker и nginx
```bash
sudo apt-get update && sudo apt-get install -y nginx git apache2-utils certbot python3-certbot-nginx
# Docker (официальный скрипт установки)
curl -fsSL https://get.docker.com | sudo sh
```

## 2. Код
```bash
sudo mkdir -p /opt/binotel && sudo chown $USER /opt/binotel
git clone https://github.com/igorosmushko-hub/binotel /opt/binotel
cd /opt/binotel
```

## 3. Ключи
```bash
cp .env.example .env
nano .env     # вставьте SIMPLEFORMS_API_KEY и BINATEL_API_KEY из Vercel (Settings -> Environment Variables)
chmod 600 .env
```

## 4. Запуск
```bash
sudo docker compose up -d --build
curl -s http://127.0.0.1:3000/api/projects | head -c 200   # должен вернуться список проектов
```

## 5. nginx + HTTPS
```bash
sudo cp deploy/nginx-binotel.conf /etc/nginx/sites-available/binotel
sudo sed -i 's/binotel.example.kz/ВАШ.ПОДДОМЕН/' /etc/nginx/sites-available/binotel
sudo ln -s /etc/nginx/sites-available/binotel /etc/nginx/sites-enabled/binotel
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d ВАШ.ПОДДОМЕН
```

## 6. Пароль на сайт (рекомендуется)
Сейчас сервис открыт любому, у кого есть ссылка, а в нём телефоны респондентов и записи.
```bash
sudo htpasswd -c /etc/nginx/.htpasswd-binotel igor
sudo sed -i 's/# auth_basic/auth_basic/' /etc/nginx/sites-available/binotel
sudo nginx -t && sudo systemctl reload nginx
```

## 7. IP сервера для 7Line
```bash
curl -s https://api.ipify.org
```
Отправьте этот IP Руслану (7Line), чтобы добавил в белый список.

## Обновление и логи
```bash
cd /opt/binotel && git pull && sudo docker compose up -d --build
sudo docker logs -f binotel
```
