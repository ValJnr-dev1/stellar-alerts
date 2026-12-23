plugins {
    `java-library`
    `maven-publish`
}

group = "io.stellaralerts"
version = "1.0.0"

repositories {
    mavenCentral()
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
    withSourcesJar()
}

dependencies {
    api("com.fasterxml.jackson.core:jackson-databind:2.17.2")
    api("com.fasterxml.jackson.datatype:jackson-datatype-jsr310:2.17.2")

    compileOnly("org.springframework.boot:spring-boot-autoconfigure:3.3.5")
    compileOnly("org.springframework:spring-web:6.1.14")
    compileOnly("jakarta.servlet:jakarta.servlet-api:6.0.0")
    compileOnly("io.micrometer:micrometer-core:1.13.6")

    testImplementation("org.junit.jupiter:junit-jupiter:5.11.3")
    testImplementation("io.micrometer:micrometer-core:1.13.6")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.withType<JavaCompile>().configureEach {
    options.release.set(17)
    options.encoding = "UTF-8"
}

tasks.test {
    useJUnitPlatform()
}

publishing {
    publications {
        create<MavenPublication>("mavenJava") {
            from(components["java"])
            artifactId = "stellar-alerts-sdk"
        }
    }
}
