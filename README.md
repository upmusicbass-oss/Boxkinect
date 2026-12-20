# Boxkinect

Aplicação web experimental para detectar e contar golpes básicos de boxe usando a câmera do navegador.

## Executar

Abra `index.html` em um servidor local (a câmera exige HTTPS ou `localhost`). Por exemplo, com Python instalado:

```bash
python3 -m http.server 8000
```

Depois acesse `http://localhost:8000` e permita o acesso à câmera. O aplicativo inclui o runtime do MediaPipe e o modelo de pose no próprio repositório, sem depender de CDN ou conexão à internet após o site ser carregado.

## MVP

- Identifica pose corporal pela câmera e desenha o esqueleto sobre a imagem.
- Conta jab, direto e gancho com heurísticas baseadas no movimento dos braços; escolha a base (ortodoxa/canhota) para separar mão da frente e de trás.
- Mostra contagem por golpe e duração da sessão.
- O vídeo é processado localmente no navegador e não é gravado nem enviado pelo app.

A classificação é aproximada: uma câmera RGB 2D pode confundir golpes, especialmente com oclusões, pouca luz, enquadramento incompleto ou câmera em ângulo. O app não substitui orientação de um treinador e não avalia segurança ou qualidade técnica. Use espaço livre e não golpeie objetos ou pessoas.

## Compatibilidade

Navegador moderno com suporte a câmera e WebAssembly. Acesso à câmera requer uma origem segura (`localhost` ou HTTPS). O modelo e a biblioteca ficam em `vendor/mediapipe`.
