package io.stellaralerts.sdk.spring;

import io.stellaralerts.sdk.StellarAlertsVerifier;
import io.stellaralerts.sdk.VerificationResult;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Optional Spring Boot servlet filter that verifies Stellar Alerts webhook
 * signatures before the request reaches the controller. Reads and caches the
 * raw request body so HMAC/Ed25519 verification uses the exact wire bytes.
 */
public class StellarAlertsWebhookFilter extends OncePerRequestFilter {

    private final StellarAlertsVerifier verifier;
    private final String pathPrefix;
    private final StellarAlertsMetrics metrics;

    public StellarAlertsWebhookFilter(
            StellarAlertsVerifier verifier,
            String pathPrefix,
            StellarAlertsMetrics metrics) {
        this.verifier = verifier;
        this.pathPrefix = (pathPrefix == null || pathPrefix.isEmpty()) ? "/webhooks" : pathPrefix;
        this.metrics = metrics;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        if (!"POST".equalsIgnoreCase(request.getMethod())) {
            return true;
        }
        String uri = request.getRequestURI();
        return uri == null || !uri.startsWith(pathPrefix);
    }

    @Override
    protected void doFilterInternal(
            HttpServletRequest request,
            HttpServletResponse response,
            FilterChain filterChain) throws ServletException, IOException {
        CachedBodyRequest cached = request instanceof CachedBodyRequest
                ? (CachedBodyRequest) request
                : new CachedBodyRequest(request);

        Map<String, String> headers = new LinkedHashMap<>();
        Enumeration<String> names = request.getHeaderNames();
        if (names != null) {
            for (String name : Collections.list(names)) {
                headers.put(name, request.getHeader(name));
            }
        }

        VerificationResult result = verifier.verify(
                new String(cached.body(), StandardCharsets.UTF_8), headers);
        if (metrics != null) {
            metrics.record(result);
        }

        if (!result.valid()) {
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            response.setContentType("application/json");
            response.setCharacterEncoding(StandardCharsets.UTF_8.name());
            String reason = result.reason() == null ? "invalid-signature" : result.reason();
            response.getWriter().write(
                    "{\"error\":\"webhook_verification_failed\",\"reason\":\"" + reason + "\"}");
            return;
        }

        filterChain.doFilter(cached, response);
    }

    private static final class CachedBodyRequest extends HttpServletRequestWrapper {
        private final byte[] body;

        CachedBodyRequest(HttpServletRequest request) throws IOException {
            super(request);
            this.body = request.getInputStream().readAllBytes();
        }

        byte[] body() {
            return body;
        }

        @Override
        public ServletInputStream getInputStream() {
            ByteArrayInputStream delegate = new ByteArrayInputStream(body);
            return new ServletInputStream() {
                @Override
                public int read() {
                    return delegate.read();
                }

                @Override
                public int read(byte[] b, int off, int len) {
                    return delegate.read(b, off, len);
                }

                @Override
                public boolean isFinished() {
                    return delegate.available() == 0;
                }

                @Override
                public boolean isReady() {
                    return true;
                }

                @Override
                public void setReadListener(ReadListener readListener) {
                    // Requests are already fully buffered before the filter chain.
                }
            };
        }

        @Override
        public BufferedReader getReader() {
            String encoding = getCharacterEncoding();
            Charset charset = encoding == null ? StandardCharsets.UTF_8 : Charset.forName(encoding);
            return new BufferedReader(new InputStreamReader(new ByteArrayInputStream(body), charset));
        }

        @Override
        public int getContentLength() {
            return body.length;
        }

        @Override
        public long getContentLengthLong() {
            return body.length;
        }
    }
}
