# Boxkinect

Aplicação web experimental para detectar e contar golpes básicos de boxe usando a câmera do navegador.

## Executar

Abra `index.html` em um servidor local (a câmera exige HTTPS ou `localhost`). Por exemplo, com Python instalado:

```bash
python3 -m http.server 8000
```

Depois acesse `http://localhost:8000` e permita o acesso à câmera. O modelo de pose é carregado no navegador a partir do CDN do MediaPipe na primeira utilização; é necessária conexão à internet.

## MVP

- Identifica pose corporal pela câmera e desenha o esqueleto sobre a imagem.
- Conta jab, direto e gancho com heurísticas baseadas no movimento dos braços; escolha a base (ortodoxa/canhota) para separar mão da frente e de trás.
- Mostra contagem por golpe e duração da sessão.
- O vídeo é processado localmente no navegador e não é gravado nem enviado pelo app.

A classificação é aproximada: uma câmera RGB 2D pode confundir golpes, especialmente com oclusões, pouca luz, enquadramento incompleto ou câmera em ângulo. O app não substitui orientação de um treinador e não avalia segurança ou qualidade técnica. Use espaço livre e não golpeie objetos ou pessoas.

## Compatibilidade

Navegador moderno com suporte a câmera e WebAssembly. Acesso à câmera requer uma origem segura (`localhost` ou HTTPS). O modelo e a biblioteca são carregados de `cdn.jsdelivr.net` e `storage.googleapis.com`.
